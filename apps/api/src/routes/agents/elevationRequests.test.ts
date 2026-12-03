import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    transaction: vi.fn(),
  },
}));

vi.mock('../../db/schema', async () => ({
  // Real, pure normalizer (#1776) — the route maps signer-group jsonb through
  // it before matching. Pulled from the actual module so the test can't drift
  // from production behavior; the drizzle tables stay mocked below.
  normalizeSignerGroupEntries: (
    await vi.importActual<typeof import('../../db/schema')>('../../db/schema')
  ).normalizeSignerGroupEntries,
  devices: {
    id: 'id',
    orgId: 'orgId',
    siteId: 'siteId',
    agentId: 'agentId',
    hostname: 'hostname',
  },
  elevationRequests: {
    id: 'id',
    status: 'status',
  },
  elevationAudit: {
    id: 'id',
    orgId: 'orgId',
    elevationRequestId: 'elevationRequestId',
  },
  approvalRequests: {
    id: 'id',
    userId: 'userId',
    elevationRequestId: 'elevationRequestId',
    status: 'status',
  },
  pamRules: {
    id: 'id',
    orgId: 'orgId',
    siteId: 'siteId',
    enabled: 'enabled',
    priority: 'priority',
    matchSignerGroupId: 'matchSignerGroupId',
  },
  pamSignerGroups: {
    id: 'id',
    orgId: 'orgId',
    signers: 'signers',
  },
  pamOrgConfig: {
    id: 'id',
    orgId: 'orgId',
    defaultUnmatchedVerdict: 'defaultUnmatchedVerdict',
  },
}));

const bridgeMocks = vi.hoisted(() => ({
  resolveElevationApprovers: vi.fn(),
  getUserPushTokens: vi.fn(),
  dispatchApprovalPushToTokens: vi.fn(),
  buildApprovalPush: vi.fn(() => ({ title: 'Approval requested', body: 'x' })),
}));
vi.mock('../../services/pamApprovers', () => ({
  resolveElevationApprovers: bridgeMocks.resolveElevationApprovers,
}));
/** What resolveElevationApprovers returns: the approvers plus the counts behind them. */
function approverResolution(approverIds: string[], candidates = approverIds.length) {
  return { approverIds, candidates, withDevice: approverIds.length };
}
// #11231: the in-app + email notice to every permission holder. Its own
// behaviour is covered by pamElevationNotify.test.ts and the real-Postgres
// elevationApproverNotify.integration.test.ts; here only the route's call.
const notifyMocks = vi.hoisted(() => ({
  notifyPendingElevation: vi.fn(async () => ({
    skipped: null, recipients: 0, inAppCreated: 0, inAppFailed: 0, emailDelivery: Promise.resolve({ sent: 0, failed: 0 }),
  })),
}));
vi.mock('../../services/pamElevationNotify', () => notifyMocks);
vi.mock('../../services/expoPush', () => ({
  getUserPushTokens: bridgeMocks.getUserPushTokens,
  dispatchApprovalPushToTokens: bridgeMocks.dispatchApprovalPushToTokens,
  buildApprovalPush: bridgeMocks.buildApprovalPush,
}));

const pamMocks = vi.hoisted(() => ({
  evaluatePamBridge: vi.fn(),
  publishEvent: vi.fn(),
}));
vi.mock('../../services/pamBridge', async (importOriginal) => {
  // Keep the real matchPathGlob (the rule engine imports it); only stub the
  // DB-touching evaluator.
  const actual = await importOriginal<typeof import('../../services/pamBridge')>();
  return { ...actual, evaluatePamBridge: pamMocks.evaluatePamBridge };
});
vi.mock('../../services/eventBus', () => ({
  publishEvent: pamMocks.publishEvent,
}));

const mocks = vi.hoisted(() => ({
  rateLimiter: vi.fn(),
}));
vi.mock('../../services/rate-limit', () => ({
  rateLimiter: mocks.rateLimiter,
}));

vi.mock('../../services/redis', () => ({
  getRedis: () => ({}),
}));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
}));

const lifecycleMocks = vi.hoisted(() => ({ createPamDecisionIntent: vi.fn() }));
vi.mock('../../services/pamActuationLifecycle', () => lifecycleMocks);

vi.mock('../../services/clientIp', () => ({
  getTrustedClientIpOrUndefined: () => '203.0.113.7',
}));

// Default ON so the rest of this suite (written before the PAM-enablement
// gate existed) doesn't have to know about it; tests exercising the gate
// itself override with mockResolvedValueOnce.
const pamConfigMocks = vi.hoisted(() => ({
  buildPamConfigUpdate: vi.fn(async () => ({ uacInterceptionEnabled: true })),
}));
vi.mock('./helpers', () => pamConfigMocks);

// #8928: the 201 carries the MSP's name for the end-user toasts.
const brandingMocks = vi.hoisted(() => ({ resolveMessageBranding: vi.fn() }));
vi.mock('../../services/endpointMessaging/brandingSnapshot', () => brandingMocks);

import { db, runOutsideDbContext, withDbAccessContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { elevationRequestsRoutes } from './elevationRequests';
import { writeAuditEvent } from '../../services/auditEvents';

const goodPayload = {
  subject_username: 'alice',
  target_executable_path: 'C:\\Windows\\System32\\mmc.exe',
  target_executable_hash: 'deadbeef'.repeat(8),
  pid: 4321,
  parent_image: 'C:\\Windows\\explorer.exe',
  command_line: 'mmc.exe compmgmt.msc',
};

function buildApp(opts: { skipAuth?: boolean } = {}): Hono {
  const app = new Hono();
  if (!opts.skipAuth) {
    app.use('/agents/*', async (c, next) => {
      c.set('agent', {
        installIncarnation: 1,
        deviceId: 'device-1',
        orgId: 'org-1',
        partnerId: 'partner-1',
        agentId: 'agent-123',
        siteId: 'site-1',
        role: 'agent',
      });
      await next();
    });
  }
  app.route('/agents', elevationRequestsRoutes);
  return app;
}

/**
 * db.select chain serving BOTH shapes the route uses:
 *   device lookup:  .from().where().limit()  -> deviceRows
 *   pam_rules load: .from().where()  (awaited) -> ruleRows
 */
function mockSelects(
  deviceRows: Array<{ id: string; orgId: string; siteId: string | null }>,
  ruleRows: unknown[] = [],
) {
  vi.mocked(db.select).mockImplementation(
    () =>
      ({
        from: vi.fn(() => ({
          where: vi.fn(() => {
            const thenable: any = Promise.resolve(ruleRows);
            thenable.limit = vi.fn().mockResolvedValue(deviceRows);
            return thenable;
          }),
        })),
      }) as any,
  );
}

/**
 * Rig db.select for the unmatched-default path, which fires three selects in
 * order: (1) device lookup [.limit() -> deviceRows], (2) pam_rules load
 * [.where() awaited -> [] (no rule matches)], (3) pam_org_config lookup
 * [.where().limit() -> configRows]. Distinguishes the device and config selects
 * (same chain shape) by call order.
 */
function mockSelectsWithConfig(
  deviceRows: Array<{ id: string; orgId: string; siteId: string | null }>,
  configRows: Array<{ verdict: string }>,
) {
  let call = 0;
  vi.mocked(db.select).mockImplementation(() => {
    call += 1;
    const isConfig = call >= 3;
    return {
      from: vi.fn(() => ({
        where: vi.fn(() => {
          // pam_rules load awaits .from().where() directly → resolve [] (no match)
          const thenable: any = Promise.resolve([]);
          thenable.limit = vi.fn().mockResolvedValue(isConfig ? configRows : deviceRows);
          return thenable;
        }),
      })),
    } as any;
  });
}

/**
 * Rig db.select for the signer-group resolution path, which fires three selects
 * in order: (1) device lookup [.limit() -> deviceRows], (2) pam_rules load
 * [.where() awaited -> ruleRows], (3) pam_signer_groups load [.where() awaited
 * -> groupRows]. Distinguishes (2) from (3) by call order.
 */
function mockSelectsWithSignerGroups(
  deviceRows: Array<{ id: string; orgId: string; siteId: string | null }>,
  ruleRows: unknown[],
  groupRows: Array<{ id: string; signers: unknown[] }>,
) {
  let call = 0;
  vi.mocked(db.select).mockImplementation(() => {
    call += 1;
    const isSignerGroupSelect = call >= 3;
    return {
      from: vi.fn(() => ({
        where: vi.fn(() => {
          const thenable: any = Promise.resolve(isSignerGroupSelect ? groupRows : ruleRows);
          thenable.limit = vi.fn().mockResolvedValue(deviceRows);
          return thenable;
        }),
      })),
    } as any;
  });
}

function happyPathInsert(returningRows: Array<{ id: string; status: string }>) {
  const returning = vi.fn().mockResolvedValue(returningRows);
  const values = vi.fn().mockReturnValue({ returning });
  vi.mocked(db.insert).mockReturnValue({ values } as any);
  return { returning, values };
}

describe('agent elevation-requests ingestion route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rateLimiter.mockResolvedValue({
      allowed: true,
      remaining: 599,
      resetAt: new Date(Date.now() + 60_000),
    });
    mockSelects([{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }]);
    // Default: no software policy binds, no PAM rules -> 'pending'.
    pamMocks.evaluatePamBridge.mockResolvedValue({ match: null, auditMatches: [] });
    pamMocks.publishEvent.mockResolvedValue('evt-1');
    // Default: no eligible approvers -> mobile bridge is a no-op.
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([]));
    bridgeMocks.getUserPushTokens.mockResolvedValue([]);
    bridgeMocks.dispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 0, dispatched: 0, errors: 0 });
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ insert: db.insert }));
    brandingMocks.resolveMessageBranding.mockResolvedValue(null);
    lifecycleMocks.createPamDecisionIntent.mockImplementation(async (_tx, input) => ({
      actuationId: 'actuation-1',
      elevationRequestId: input.request.id,
      requestRevision: input.requestRevision,
      generation: 1,
      desiredState: input.decision === 'denied' ? 'cleanup' : 'active',
    }));
  });

  describe('supportName for the end-user notices (#8928)', () => {
    const submit = () => buildApp().request('/agents/agent-123/elevation-requests', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(goodPayload),
    });
    const partnerBranding = {
      partnerId: 'partner-1', senderIdentity: 'partner' as const,
      branding: { companyName: 'Contoso IT', displayName: 'Contoso IT', accent: null },
    };

    it('returns supportName from partner branding', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      brandingMocks.resolveMessageBranding.mockResolvedValueOnce(partnerBranding);
      const res = await submit();
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ id: 'req-uuid', status: 'pending', pendingExpiresAt: expect.any(String), supportName: 'Contoso IT' });
      expect(brandingMocks.resolveMessageBranding).toHaveBeenCalledWith('org-1');
    });

    it('omits supportName when branding is null', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      const res = await submit();
      expect(await res.json()).toEqual({ id: 'req-uuid', status: 'pending', pendingExpiresAt: expect.any(String) });
    });

    it('omits supportName for the generic sender identity (the agent says "IT")', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      brandingMocks.resolveMessageBranding.mockResolvedValueOnce({
        ...partnerBranding, senderIdentity: 'generic',
        branding: { companyName: 'Your IT support team', displayName: 'Your IT support team', accent: null },
      });
      expect(await (await submit()).json()).toEqual({ id: 'req-uuid', status: 'pending', pendingExpiresAt: expect.any(String) });
    });

    it('caps supportName at 120 code points', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      const long = 'é'.repeat(130);
      brandingMocks.resolveMessageBranding.mockResolvedValueOnce({
        ...partnerBranding, branding: { companyName: long, displayName: long, accent: null },
      });
      const body = await (await submit()).json() as { supportName: string };
      expect(Array.from(body.supportName)).toHaveLength(120);
    });

    it('submit succeeds when branding throws, and the failed lookup is logged at warn', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      brandingMocks.resolveMessageBranding.mockRejectedValueOnce(new Error('partner lookup failed'));
      const res = await submit();
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ id: 'req-uuid', status: 'pending', pendingExpiresAt: expect.any(String) });
      // A lookup broken fleet-wide would make every toast say "IT": it must be
      // visible at warn, not hidden at debug.
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('support-name lookup failed for org=org-1'),
        expect.any(Error),
      );
      warn.mockRestore();
    });

    it('branding resolves outside the org transaction, in a system context', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      const order: string[] = [];
      vi.mocked(withDbAccessContext).mockImplementation(async (_ctx: any, fn: any) => {
        order.push('org:open');
        try { return await fn(); } finally { order.push('org:close'); }
      });
      vi.mocked(runOutsideDbContext).mockImplementation(((fn: any) => { order.push('outside'); return fn(); }) as any);
      vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: any) => { order.push('system'); return fn(); }) as any);
      brandingMocks.resolveMessageBranding.mockImplementationOnce(async () => {
        order.push('branding');
        return partnerBranding;
      });
      expect((await submit()).status).toBe(201);
      // The org-scoped transaction has closed before branding opens its own
      // system context, so the submit never holds two pooled connections.
      const brandingAt = order.indexOf('branding');
      expect(order.lastIndexOf('org:close')).toBeLessThan(brandingAt);
      expect(order.slice(brandingAt - 2, brandingAt)).toEqual(['outside', 'system']);
    });

    it('a non-201 response resolves no branding', async () => {
      mockSelects([]);
      const res = await submit();
      expect(res.status).not.toBe(201);
      expect(brandingMocks.resolveMessageBranding).not.toHaveBeenCalled();
    });
  });

  describe('#10190 W07: pendingExpiresAt and first_question_renderer', () => {
    const submit = (extra: Record<string, unknown> = {}) => buildApp().request('/agents/agent-123/elevation-requests', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...goodPayload, ...extra }),
    });

    it('a pending 201 carries pendingExpiresAt = requested_at + the stale-pending TTL (15 min default)', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      // A plausible agent clock (5 min ago): inside the clamp, so exact.
      const observedAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 5 * 60_000);
      const res = await submit({ observed_at: observedAt.toISOString() });
      expect(res.status).toBe(201);
      const body = await res.json() as { pendingExpiresAt?: string };
      expect(body.pendingExpiresAt).toBe(new Date(observedAt.getTime() + 15 * 60_000).toISOString());
    });

    it.each([
      ['an agent clock far in the past', '2020-01-01T00:00:00.000Z', 0],
      ['an agent clock far in the future', '2099-01-01T00:00:00.000Z', 15],
    ])('pendingExpiresAt is clamped to [now, now + TTL] for %s', async (_label, observedAt, minutesFromNow) => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      const before = Date.now();
      const res = await submit({ observed_at: observedAt });
      const after = Date.now();
      const at = Date.parse((await res.json() as { pendingExpiresAt: string }).pendingExpiresAt);
      expect(at).toBeGreaterThanOrEqual(before + minutesFromNow * 60_000);
      expect(at).toBeLessThanOrEqual(after + minutesFromNow * 60_000);
    });

    it('a non-pending 201 carries no pendingExpiresAt', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'auto_approved' }]);
      pamMocks.evaluatePamBridge.mockResolvedValue({ match: 'allowlist', policyId: 'pol-2', auditMatches: [] });
      const res = await submit();
      expect(res.status).toBe(201);
      expect(await res.json()).not.toHaveProperty('pendingExpiresAt');
    });

    it.each(['assist', 'native', 'headless'] as const)('first_question_renderer %s is recorded in the audit details', async (renderer) => {
      const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      const res = await submit({ first_question_renderer: renderer });
      expect(res.status).toBe(201);
      expect(vi.mocked(writeAuditEvent)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: expect.objectContaining({ first_question_renderer: renderer }),
      }));
      // ... and on the 'requested' elevation_audit row.
      const auditInsert = values.mock.calls.map((c) => c[0]).find((v) => Array.isArray(v)) as Array<{ eventType: string; details: Record<string, unknown> }>;
      expect(auditInsert.find((r) => r.eventType === 'requested')?.details.first_question_renderer).toBe(renderer);
    });

    it('an unknown first_question_renderer is dropped, never a 400', async () => {
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
      const res = await submit({ first_question_renderer: 'hologram' });
      expect(res.status).toBe(201);
      const details = vi.mocked(writeAuditEvent).mock.calls[0]![1].details as Record<string, unknown>;
      expect(details).not.toHaveProperty('first_question_renderer');
    });
  });

  it('inserts an elevation request and returns id + status', async () => {
    const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const app = buildApp();
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toEqual({ id: 'req-uuid', status: 'pending', pendingExpiresAt: expect.any(String) });

    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'device-1',
        orgId: 'org-1',
        flowType: 'uac_intercept',
        subjectUsername: 'alice',
        targetExecutablePath: 'C:\\Windows\\System32\\mmc.exe',
        status: 'pending',
        clientIp: '203.0.113.7',
      }),
    );
    const submits = vi.mocked(writeAuditEvent).mock.calls.filter(
      ([, event]) => event.action === 'agent.elevation_request.submit',
    );
    expect(submits).toHaveLength(1);
  });

  it('returns 404 when the agent_id does not match any device', async () => {
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
    mockSelects([]);

    const app = buildApp();
    const response = await app.request('/agents/agent-unknown/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });

    expect(response.status).toBe(404);
  });

  it('returns 429 when the per-device rate limit is exceeded', async () => {
    mocks.rateLimiter.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: new Date(Date.now() + 60_000),
    });

    const app = buildApp();
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });

    expect(response.status).toBe(429);
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('returns 413 when Content-Length exceeds the 32 KB body cap', async () => {
    const app = buildApp();
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(64 * 1024),
      },
      body: JSON.stringify(goodPayload),
    });

    expect(response.status).toBe(413);
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('rejects payloads missing required fields with 400', async () => {
    const app = buildApp();
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // No subject_username
      body: JSON.stringify({
        target_executable_path: 'C:\\foo.exe',
      }),
    });

    expect(response.status).toBe(400);
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('rejects target_executable_path that exceeds 4096 chars', async () => {
    const app = buildApp();
    const huge = 'C:\\' + 'a'.repeat(4100);
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...goodPayload, target_executable_path: huge }),
    });
    expect(response.status).toBe(400);
  });

  it('accepts minimal payload (only required fields)', async () => {
    happyPathInsert([{ id: 'req-min', status: 'pending' }]);

    const app = buildApp();
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject_username: 'svc_acct',
        target_executable_path: '/usr/local/bin/foo',
      }),
    });

    expect(response.status).toBe(201);
  });

  it('uses observed_at from the payload when present', async () => {
    const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const observedAt = '2026-05-20T12:00:00.000Z';
    const app = buildApp();
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...goodPayload, observed_at: observedAt }),
    });

    expect(response.status).toBe(201);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedAt: new Date(observedAt),
      }),
    );
  });

  it('rate-limit key is scoped per device, not per agentId in URL', async () => {
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const app = buildApp();
    await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });

    expect(mocks.rateLimiter).toHaveBeenCalledWith(
      expect.anything(),
      'elevation:rate:device:device-1',
      600,
      60,
    );
  });

  it('refuses ingest with no insert/fan-out when PAM/UAC interception is disabled for the device', async () => {
    pamConfigMocks.buildPamConfigUpdate.mockResolvedValueOnce({ uacInterceptionEnabled: false });
    const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const app = buildApp();
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ id: null, status: 'ignored' });
    expect(values).not.toHaveBeenCalled();
    expect(bridgeMocks.resolveElevationApprovers).not.toHaveBeenCalled();
    expect(pamConfigMocks.buildPamConfigUpdate).toHaveBeenCalledWith('device-1', { orgId: 'org-1' });
  });

  it('proceeds with normal decisioning when PAM/UAC interception is enabled', async () => {
    pamConfigMocks.buildPamConfigUpdate.mockResolvedValueOnce({ uacInterceptionEnabled: true });
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const app = buildApp();
    const response = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });

    expect(response.status).toBe(201);
  });
});

describe('ingest decisioning (#1163)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rateLimiter.mockResolvedValue({
      allowed: true,
      remaining: 599,
      resetAt: new Date(Date.now() + 60_000),
    });
    mockSelects([{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }]);
    pamMocks.evaluatePamBridge.mockResolvedValue({ match: null, auditMatches: [] });
    pamMocks.publishEvent.mockResolvedValue('evt-1');
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([]));
    bridgeMocks.getUserPushTokens.mockResolvedValue([]);
    bridgeMocks.dispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 0, dispatched: 0, errors: 0 });
  });

  async function post(app: Hono) {
    return app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });
  }

  it('blocklist policy match -> denied + elevation.denied event', async () => {
    pamMocks.evaluatePamBridge.mockResolvedValue({
      match: 'blocklist',
      policyId: 'pol-1',
      auditMatches: [],
    });
    const { values } = happyPathInsert([{ id: 'req-1', status: 'denied' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'denied',
        softwarePolicyMatchId: 'pol-1',
        denialReason: 'Blocked by software policy',
      }),
    );
    expect(pamMocks.publishEvent).toHaveBeenCalledWith(
      'elevation.denied',
      'org-1',
      expect.objectContaining({ elevationRequestId: 'req-1' }),
      'pam-ingest',
    );
  });

  it('allowlist policy match -> auto_approved with expiry + event', async () => {
    pamMocks.evaluatePamBridge.mockResolvedValue({
      match: 'allowlist',
      policyId: 'pol-2',
      auditMatches: [],
    });
    const { values } = happyPathInsert([{ id: 'req-2', status: 'auto_approved' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    const call = vi
      .mocked(values)
      .mock.calls.find(
        (args) => (args[0] as { status?: string }).status === 'auto_approved',
      );
    expect(call).toBeTruthy();
    const inserted = call![0] as { expiresAt: Date; approvedAt: Date; softwarePolicyMatchId: string };
    expect(inserted.softwarePolicyMatchId).toBe('pol-2');
    expect(inserted.approvedAt).toBeInstanceOf(Date);
    expect(inserted.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(pamMocks.publishEvent).toHaveBeenCalledWith(
      'elevation.auto_approved',
      'org-1',
      expect.objectContaining({ softwarePolicyId: 'pol-2' }),
      'pam-ingest',
    );
  });

  it('a decision intent refused for an unverifiable target hash surfaces as denied + refused, not a silent 500 or a false "auto_approved"', async () => {
    pamMocks.evaluatePamBridge.mockResolvedValue({
      match: 'allowlist',
      policyId: 'pol-2',
      auditMatches: [],
    });
    lifecycleMocks.createPamDecisionIntent.mockResolvedValueOnce({
      actuationId: '',
      elevationRequestId: 'req-refused',
      requestRevision: 1,
      generation: 0,
      desiredState: 'cleanup',
      refusalReason: 'Target identity could not be verified on the device; re-request elevation.',
    });
    happyPathInsert([{ id: 'req-refused', status: 'auto_approved' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ id: 'req-refused', status: 'denied', enforcementStatus: 'refused' });
  });

  it('a refused auto-approval publishes elevation.denied with the reason, never elevation.auto_approved', async () => {
    const refusal = 'Target identity could not be verified on the device; re-request elevation.';
    pamMocks.evaluatePamBridge.mockResolvedValue({
      match: 'allowlist',
      policyId: 'pol-2',
      auditMatches: [],
    });
    lifecycleMocks.createPamDecisionIntent.mockResolvedValueOnce({
      actuationId: '',
      elevationRequestId: 'req-refused',
      requestRevision: 1,
      generation: 0,
      desiredState: 'cleanup',
      refusalReason: refusal,
    });
    happyPathInsert([{ id: 'req-refused', status: 'auto_approved' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);

    expect(pamMocks.publishEvent).toHaveBeenCalledWith(
      'elevation.denied',
      'org-1',
      expect.objectContaining({
        elevationRequestId: 'req-refused',
        status: 'denied',
        enforcementStatus: 'refused',
        reason: refusal,
      }),
      'pam-ingest',
    );
    expect(pamMocks.publishEvent).not.toHaveBeenCalledWith(
      'elevation.auto_approved',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('pam rule auto_deny (real engine) -> denied with rule metadata', async () => {
    const rule = {
      id: 'rule-1',
      orgId: 'org-1',
      siteId: null,
      name: 'Block mmc',
      description: null,
      enabled: true,
      priority: 10,
      matchSigner: null,
      matchHash: null,
      matchPathGlob: 'C:\\Windows\\System32\\mmc.exe',
      matchParentImage: null,
      matchUser: null,
      matchAdGroup: null,
      timeWindow: null,
      verdict: 'auto_deny',
      approvalDurationMinutes: null,
      createdByUserId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mockSelects([{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }], [rule]);
    const { values } = happyPathInsert([{ id: 'req-3', status: 'denied' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'denied',
        denialReason: 'Blocked by PAM rule "Block mmc"',
        softwarePolicyMatchId: null,
      }),
    );
  });

  it('pam rule matchSignerGroupId resolves the group -> auto_approved', async () => {
    const rule = {
      id: 'rule-sg',
      orgId: 'org-1',
      siteId: null,
      name: 'Trusted vendors',
      description: null,
      enabled: true,
      priority: 10,
      matchSigner: null,
      matchSignerGroupId: 'grp-1',
      matchHash: null,
      matchPathGlob: null,
      matchParentImage: null,
      matchCommandLine: null,
      matchUser: null,
      matchAdGroup: null,
      matchToolName: null,
      matchRiskTier: null,
      matchNegate: null,
      timeWindow: null,
      verdict: 'auto_approve',
      approvalDurationMinutes: null,
      createdByUserId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    // The group's members include the candidate's signer (matched case-insensitively).
    mockSelectsWithSignerGroups(
      [{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }],
      [rule],
      [{ id: 'grp-1', signers: ['Other Vendor', 'Acme Corp'] }],
    );
    const { values } = happyPathInsert([{ id: 'req-sg', status: 'auto_approved' }]);

    const res = await buildApp().request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...goodPayload, target_executable_signer: 'acme corp' }),
    });

    expect(res.status).toBe(201);
    const call = vi
      .mocked(values)
      .mock.calls.find((args) => (args[0] as { status?: string }).status === 'auto_approved');
    expect(call).toBeTruthy();
    const inserted = call![0] as {
      approvedAt: Date;
      expiresAt: Date;
      metadata: { pam_rule_id: string };
    };
    // The signer group resolved the candidate signer -> the rule matched.
    expect(inserted.metadata.pam_rule_id).toBe('rule-sg');
    expect(inserted.approvedAt).toBeInstanceOf(Date);
    expect(inserted.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(pamMocks.publishEvent).toHaveBeenCalledWith(
      'elevation.auto_approved',
      'org-1',
      expect.objectContaining({ elevationRequestId: 'req-sg' }),
      'pam-ingest',
    );
  });

  it('thumbprint-pinned signer group: auto_approves only with the matching thumbprint (#1776)', async () => {
    const REAL_TP = 'a'.repeat(64);
    const rule = {
      id: 'rule-tp',
      orgId: 'org-1',
      siteId: null,
      name: 'Pinned vendor',
      description: null,
      enabled: true,
      priority: 10,
      matchSigner: null,
      matchSignerThumbprint: null,
      matchSignerGroupId: 'grp-tp',
      matchHash: null,
      matchPathGlob: null,
      matchParentImage: null,
      matchCommandLine: null,
      matchUser: null,
      matchAdGroup: null,
      matchToolName: null,
      matchRiskTier: null,
      matchNegate: null,
      timeWindow: null,
      verdict: 'auto_approve',
      approvalDurationMinutes: null,
      createdByUserId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    // Group entry pins both the trusted CN and its real leaf-cert thumbprint.
    mockSelectsWithSignerGroups(
      [{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }],
      [rule],
      [{ id: 'grp-tp', signers: [{ subjectCn: 'Acme Corp', thumbprint: REAL_TP }] }],
    );
    const { values } = happyPathInsert([{ id: 'req-tp', status: 'auto_approved' }]);

    // A forged "Acme Corp" cert (matching CN, NO thumbprint reported) must NOT
    // auto-approve — it falls through to pending.
    const forged = await buildApp().request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...goodPayload, target_executable_signer: 'Acme Corp' }),
    });
    expect(forged.status).toBe(201);
    expect(
      vi
        .mocked(values)
        .mock.calls.find((args) => (args[0] as { status?: string }).status === 'auto_approved'),
    ).toBeUndefined();

    // The legitimate publisher (matching CN + matching thumbprint) auto-approves.
    vi.mocked(values).mockClear();
    mockSelectsWithSignerGroups(
      [{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }],
      [rule],
      [{ id: 'grp-tp', signers: [{ subjectCn: 'Acme Corp', thumbprint: REAL_TP }] }],
    );
    const ok = await buildApp().request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...goodPayload,
        target_executable_signer: 'Acme Corp',
        target_executable_signer_thumbprint: REAL_TP,
      }),
    });
    expect(ok.status).toBe(201);
    expect(
      vi
        .mocked(values)
        .mock.calls.find((args) => (args[0] as { status?: string }).status === 'auto_approved'),
    ).toBeTruthy();
  });

  it('pam rule ignore -> no insert, 200 ignored', async () => {
    const rule = {
      id: 'rule-2',
      orgId: 'org-1',
      siteId: null,
      name: 'Ignore mmc noise',
      description: null,
      enabled: true,
      priority: 5,
      matchSigner: null,
      matchHash: null,
      matchPathGlob: 'C:\\Windows\\System32\\*.exe',
      matchParentImage: null,
      matchUser: null,
      matchAdGroup: null,
      timeWindow: null,
      verdict: 'ignore',
      approvalDurationMinutes: null,
      createdByUserId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mockSelects([{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }], [rule]);
    happyPathInsert([{ id: 'never', status: 'never' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: null, status: 'ignored' });
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    expect(vi.mocked(writeAuditEvent)).toHaveBeenCalledOnce();
  });

  it('no policy + no rule + org default auto_deny -> denied (source default)', async () => {
    mockSelectsWithConfig(
      [{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }],
      [{ verdict: 'auto_deny' }],
    );
    const { values } = happyPathInsert([{ id: 'req-def', status: 'denied' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'denied',
        denialReason: 'Blocked by org default (no matching policy or rule)',
        softwarePolicyMatchId: null,
      }),
    );
    expect(pamMocks.publishEvent).toHaveBeenCalledWith(
      'elevation.denied',
      'org-1',
      expect.objectContaining({ elevationRequestId: 'req-def' }),
      'pam-ingest',
    );
  });

  it('no policy + no rule + no config row -> stays pending (historical default)', async () => {
    mockSelectsWithConfig([{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }], []);
    const { values } = happyPathInsert([{ id: 'req-pend', status: 'pending' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }));
    expect(pamMocks.publishEvent).toHaveBeenCalledWith(
      'elevation.requested',
      'org-1',
      expect.anything(),
      'pam-ingest',
    );
  });

  it('bridge failure fails SAFE to pending (never auto-approves on error)', async () => {
    pamMocks.evaluatePamBridge.mockRejectedValue(new Error('policy resolver down'));
    const { values } = happyPathInsert([{ id: 'req-4', status: 'pending' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending' }),
    );
    expect(pamMocks.publishEvent).toHaveBeenCalledWith(
      'elevation.requested',
      'org-1',
      expect.anything(),
      'pam-ingest',
    );
  });
});

import { elevationVerdictToRiskTier } from './elevationRequests';

describe('elevationVerdictToRiskTier', () => {
  it('maps a blocklist verdict to critical', () => {
    expect(
      elevationVerdictToRiskTier({ match: 'blocklist', auditMatches: [] }, true),
    ).toBe('critical');
  });

  it('maps an allowlist verdict to low', () => {
    expect(
      elevationVerdictToRiskTier({ match: 'allowlist', auditMatches: [] }, false),
    ).toBe('low');
  });

  it('no verdict + signed -> medium', () => {
    expect(elevationVerdictToRiskTier(null, true)).toBe('medium');
    expect(elevationVerdictToRiskTier({ match: null, auditMatches: [] }, true)).toBe('medium');
  });

  it('no verdict + unsigned -> high', () => {
    expect(elevationVerdictToRiskTier(null, false)).toBe('high');
  });
});

describe('#1254 mobile approval bridge (fan-out)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rateLimiter.mockResolvedValue({
      allowed: true,
      remaining: 599,
      resetAt: new Date(Date.now() + 60_000),
    });
    mockSelects([{ id: 'device-1', orgId: 'org-1', siteId: 'site-1', hostname: 'WS-01' } as any]);
    pamMocks.evaluatePamBridge.mockResolvedValue({ match: null, auditMatches: [] });
    pamMocks.publishEvent.mockResolvedValue('evt-1');
    bridgeMocks.getUserPushTokens.mockResolvedValue([
      { token: 'ExponentPushToken[abc]', platform: 'ios', provider: 'expo' },
    ]);
    bridgeMocks.dispatchApprovalPushToTokens.mockResolvedValue({
      tokensFound: 1,
      dispatched: 1,
      errors: 0,
    });
  });

  async function post(app: Hono) {
    return app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });
  }

  // Capture approval_requests inserts (the bridge) distinctly from the
  // elevation/audit inserts that share the same db.insert mock.
  function approvalValueCalls(values: ReturnType<typeof vi.fn>) {
    return values.mock.calls.filter(
      (args) => (args[0] as { actionToolName?: string }).actionToolName === 'uac_intercept',
    );
  }

  it('pending uac_intercept fans out one approval per approver + pushes', async () => {
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a', 'user-b']));
    const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);

    expect(bridgeMocks.resolveElevationApprovers).toHaveBeenCalledWith('org-1');
    const approvalCalls = approvalValueCalls(values);
    expect(approvalCalls).toHaveLength(2);
    expect(approvalCalls[0]![0]).toEqual(
      expect.objectContaining({
        userId: 'user-a',
        elevationRequestId: 'req-uuid',
        requestingClientLabel: 'Breeze Agent',
        requestingMachineLabel: 'WS-01',
        actionToolName: 'uac_intercept',
        status: 'pending',
      }),
    );
    expect(approvalCalls[1]![0]).toEqual(
      expect.objectContaining({ userId: 'user-b', elevationRequestId: 'req-uuid' }),
    );
    // Push attempted for each approver.
    expect(bridgeMocks.getUserPushTokens).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.dispatchApprovalPushToTokens).toHaveBeenCalledTimes(2);
  });

  it('auto_approved elevation does NOT trigger the bridge', async () => {
    pamMocks.evaluatePamBridge.mockResolvedValue({
      match: 'allowlist',
      policyId: 'pol-2',
      auditMatches: [],
    });
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a']));
    happyPathInsert([{ id: 'req-auto', status: 'auto_approved' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(bridgeMocks.resolveElevationApprovers).not.toHaveBeenCalled();
  });

  it('denied elevation does NOT trigger the bridge', async () => {
    pamMocks.evaluatePamBridge.mockResolvedValue({
      match: 'blocklist',
      policyId: 'pol-1',
      auditMatches: [],
    });
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a']));
    happyPathInsert([{ id: 'req-deny', status: 'denied' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(bridgeMocks.resolveElevationApprovers).not.toHaveBeenCalled();
  });

  it('#11231: a pending request notifies the permission holders with the device, org and site', async () => {
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([]));
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(notifyMocks.notifyPendingElevation).toHaveBeenCalledOnce();
    expect(notifyMocks.notifyPendingElevation).toHaveBeenCalledWith({
      elevationRequestId: 'req-uuid',
      orgId: 'org-1',
      siteId: 'site-1',
      deviceId: 'device-1',
      deviceHostname: 'WS-01',
    });
  });

  it('#11231: a failing notifier still returns 201 and keeps the approval fan-out', async () => {
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a']));
    notifyMocks.notifyPendingElevation.mockRejectedValueOnce(new Error('notify exploded'));
    const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(approvalValueCalls(values)).toHaveLength(1);
      await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(
        '[ElevationRequests] approver notification failed for request=req-uuid: Error',
      ));
    } finally {
      errors.mockRestore();
    }
  });

  it('#11231: the 201 does not wait for the notifier', async () => {
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([]));
    notifyMocks.notifyPendingElevation.mockReturnValueOnce(new Promise(() => {}));
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(notifyMocks.notifyPendingElevation).toHaveBeenCalledOnce();
  });

  it('#11231: a failing mobile bridge does not stop the notice', async () => {
    // The fan-out's own system context failing (at commit, say) is not caught
    // inside the fan-out (#12889 catches the lookups), so it reaches the bridge catch.
    vi.mocked(withSystemDbAccessContext).mockRejectedValueOnce(new Error('system context down'));
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(errors).toHaveBeenCalledWith(
        '[ElevationRequests] mobile bridge failed for request=req-uuid:',
        expect.objectContaining({ message: 'system context down' }),
      );
      expect(notifyMocks.notifyPendingElevation).toHaveBeenCalledOnce();
    } finally {
      errors.mockRestore();
    }
  });

  it('#11231: auto-approved and denied requests notify nobody', async () => {
    pamMocks.evaluatePamBridge.mockResolvedValueOnce({ match: 'allowlist', policyId: 'pol-2', auditMatches: [] });
    happyPathInsert([{ id: 'req-auto', status: 'auto_approved' }]);
    expect((await post(buildApp())).status).toBe(201);

    pamMocks.evaluatePamBridge.mockResolvedValueOnce({ match: 'blocklist', policyId: 'pol-1', auditMatches: [] });
    happyPathInsert([{ id: 'req-deny', status: 'denied' }]);
    expect((await post(buildApp())).status).toBe(201);

    expect(notifyMocks.notifyPendingElevation).not.toHaveBeenCalled();
  });

  it('approver resolution throwing still returns 201 (best-effort)', async () => {
    bridgeMocks.resolveElevationApprovers.mockRejectedValue(new Error('db down'));
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: 'req-uuid', status: 'pending', pendingExpiresAt: expect.any(String) });
  });

  describe('a pending request that reaches no approver (#11231)', () => {
    let warn: MockInstance<typeof console.warn>;
    let error: MockInstance<typeof console.error>;
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      error = vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      warn.mockRestore();
      error.mockRestore();
      vi.mocked(writeAuditEvent).mockReset();
      vi.mocked(withDbTransaction).mockReset();
    });

    // Tracks how many savepoints are open, so a test can show a caught lookup ran
    // inside one: without it the failure rethrows when the fan-out commits (#11203).
    function countSavepoints() {
      const savepoints = { depth: 0 };
      vi.mocked(withDbTransaction).mockImplementation(async (fn) => {
        savepoints.depth += 1;
        try {
          return await fn();
        } finally {
          savepoints.depth -= 1;
        }
      });
      return savepoints;
    }

    const noApproverAudits = () => vi.mocked(writeAuditEvent).mock.calls
      .map(([, event]) => event)
      .filter((event) => event.action === 'agent.elevation_request.no_approver');
    const noApproverWarnings = () => warn.mock.calls
      .filter(([message]) => message === '[ElevationRequests] pending elevation reached no approver')
      .map(([, fields]) => fields);
    const bridgeFailures = () => error.mock.calls
      .filter(([message]) => String(message).includes('mobile bridge failed'));

    it('nobody holds pam:approve: audited and logged as no_permission_holder with zero counts', async () => {
      bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([], 0));
      const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(approvalValueCalls(values)).toHaveLength(0);
      expect(noApproverAudits()).toEqual([expect.objectContaining({
        orgId: 'org-1',
        actorType: 'agent',
        actorId: 'agent-123',
        resourceType: 'elevation_request',
        resourceId: 'req-uuid',
        details: {
          flow_type: 'uac_intercept',
          reason: 'no_permission_holder',
          permission_holders: 0,
          with_notifying_device: 0,
        },
      })]);
      expect(noApproverWarnings()).toEqual([{
        elevationRequestId: 'req-uuid',
        orgId: 'org-1',
        reason: 'no_permission_holder',
        permissionHolders: 0,
        withNotifyingDevice: 0,
      }]);
      expect(bridgeFailures()).toEqual([]);
    });

    it('holders without a notifying phone: audited and logged as no_notifying_device with the holder count', async () => {
      bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([], 3));
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(noApproverAudits()).toEqual([expect.objectContaining({
        resourceId: 'req-uuid',
        details: {
          flow_type: 'uac_intercept',
          reason: 'no_notifying_device',
          permission_holders: 3,
          with_notifying_device: 0,
        },
      })]);
      expect(noApproverWarnings()).toEqual([expect.objectContaining({
        reason: 'no_notifying_device',
        permissionHolders: 3,
        withNotifyingDevice: 0,
      })]);
      expect(bridgeFailures()).toEqual([]);
    });

    it('carries no identities: no username, path or command line in the audit details or the log line', async () => {
      bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([], 1));
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

      await post(buildApp());
      const recorded = JSON.stringify([noApproverAudits(), noApproverWarnings()]);
      expect(recorded).not.toContain('alice');
      expect(recorded).not.toContain('mmc.exe');
    });

    // Fails every approval_requests insert; the elevation row insert succeeds.
    function failingApprovalInserts() {
      const values = vi.fn((row: { actionToolName?: string }) => ({
        returning: row.actionToolName === 'uac_intercept'
          ? vi.fn().mockRejectedValue(Object.assign(new Error('insert denied'), { cause: { code: '42501' } }))
          : vi.fn().mockResolvedValue([{ id: 'req-uuid', status: 'pending' }]),
      }));
      vi.mocked(db.insert).mockReturnValue({ values } as any);
      return { values };
    }

    it('#12749: approvers resolved but every approval insert failed: audited and logged as approval_insert_failed', async () => {
      bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a', 'user-b'], 5));
      const { values } = failingApprovalInserts();

      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(approvalValueCalls(values)).toHaveLength(2);
      expect(noApproverAudits()).toEqual([expect.objectContaining({
        orgId: 'org-1',
        actorType: 'agent',
        actorId: 'agent-123',
        resourceType: 'elevation_request',
        resourceId: 'req-uuid',
        details: {
          flow_type: 'uac_intercept',
          reason: 'approval_insert_failed',
          permission_holders: 5,
          with_notifying_device: 2,
        },
      })]);
      expect(noApproverWarnings()).toEqual([{
        elevationRequestId: 'req-uuid',
        orgId: 'org-1',
        reason: 'approval_insert_failed',
        permissionHolders: 5,
        withNotifyingDevice: 2,
      }]);
      expect(bridgeFailures()).toEqual([]);
      // Nobody was asked, so no push went out.
      expect(bridgeMocks.dispatchApprovalPushToTokens).not.toHaveBeenCalled();
    });

    it('#12749: one approval insert failing while another succeeds records nothing', async () => {
      bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a', 'user-b']));
      let approvalInserts = 0;
      const values = vi.fn((row: { actionToolName?: string }) => ({
        returning: row.actionToolName === 'uac_intercept' && approvalInserts++ === 0
          ? vi.fn().mockRejectedValue(new Error('insert denied'))
          : vi.fn().mockResolvedValue([{ id: 'req-uuid', status: 'pending' }]),
      }));
      vi.mocked(db.insert).mockReturnValue({ values } as any);

      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(approvalValueCalls(values)).toHaveLength(2);
      expect(noApproverAudits()).toEqual([]);
      expect(noApproverWarnings()).toEqual([]);
    });

    it('#12889: a failed push-token lookup for one approver still asks and pushes to the next', async () => {
      bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a', 'user-b']));
      const savepoints = countSavepoints();
      const lookupDepths: number[] = [];
      const userBTokens = [{ token: 'ExponentPushToken[b]', platform: 'ios', provider: 'expo' }];
      bridgeMocks.getUserPushTokens.mockImplementation(async (userId: string) => {
        lookupDepths.push(savepoints.depth);
        if (userId === 'user-a') throw Object.assign(new Error('lookup failed'), { cause: { code: '57014' } });
        return userBTokens;
      });
      const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

      const res = await post(buildApp());
      expect(res.status).toBe(201);
      // Both approval rows stand: user-a is still asked, only without a push.
      expect(approvalValueCalls(values)).toHaveLength(2);
      expect(bridgeMocks.dispatchApprovalPushToTokens).toHaveBeenCalledOnce();
      expect(bridgeMocks.dispatchApprovalPushToTokens).toHaveBeenCalledWith(userBTokens, expect.anything());
      // Each lookup ran in its own savepoint, so a failed one cannot roll back the rows already inserted.
      expect(lookupDepths).toEqual([1, 1]);
      expect(error).toHaveBeenCalledWith(
        '[ElevationRequests] push-token lookup failed for user=user-a elevation=req-uuid: 57014',
      );
      expect(bridgeFailures()).toEqual([]);
      expect(noApproverAudits()).toEqual([]);
    });

    it('a request that reached an approver records nothing', async () => {
      bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a'], 4));
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(noApproverAudits()).toEqual([]);
      expect(noApproverWarnings()).toEqual([]);
    });

    it('#12889: a failed approver lookup: audited and logged as approver_lookup_failed with null counts', async () => {
      const savepoints = countSavepoints();
      const lookupDepths: number[] = [];
      bridgeMocks.resolveElevationApprovers.mockImplementation(async () => {
        lookupDepths.push(savepoints.depth);
        throw Object.assign(new Error('lookup failed'), { cause: { code: '57014' } });
      });
      const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(approvalValueCalls(values)).toHaveLength(0);
      // The counts are unknown, not zero: zero would read as "nobody holds pam:approve".
      expect(noApproverAudits()).toEqual([expect.objectContaining({
        orgId: 'org-1',
        actorType: 'agent',
        actorId: 'agent-123',
        resourceType: 'elevation_request',
        resourceId: 'req-uuid',
        details: {
          flow_type: 'uac_intercept',
          reason: 'approver_lookup_failed',
          permission_holders: null,
          with_notifying_device: null,
        },
      })]);
      expect(noApproverWarnings()).toEqual([{
        elevationRequestId: 'req-uuid',
        orgId: 'org-1',
        reason: 'approver_lookup_failed',
        permissionHolders: null,
        withNotifyingDevice: null,
      }]);
      // The lookup ran in its own savepoint, so its caught failure cannot fail the fan-out's commit.
      expect(lookupDepths).toEqual([1]);
      expect(error).toHaveBeenCalledWith('[ElevationRequests] approver lookup failed for elevation=req-uuid: 57014');
      expect(bridgeFailures()).toEqual([]);
    });

    it('an audit write that throws does not fail the agent request', async () => {
      bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([], 0));
      vi.mocked(writeAuditEvent).mockImplementation((_c, event) => {
        if (event.action === 'agent.elevation_request.no_approver') throw new Error('audit down');
      });
      happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

      const res = await post(buildApp());
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ id: 'req-uuid', status: 'pending', pendingExpiresAt: expect.any(String) });
    });
  });

  it('a failing push does not abort the remaining approvers', async () => {
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution(['user-a', 'user-b']));
    bridgeMocks.dispatchApprovalPushToTokens.mockRejectedValueOnce(new Error('push 500'));
    const { values } = happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const res = await post(buildApp());
    expect(res.status).toBe(201);
    // Both approval rows still inserted despite the first push throwing.
    expect(approvalValueCalls(values)).toHaveLength(2);
  });
});

// #6130 / #1105 — the ingest route used to run under agentAuthMiddleware's
// request-long `withDbAccessContext`, so its per-device `rateLimiter` Redis
// round-trip pinned a pooled Postgres connection idle-in-transaction on every
// UAC observation. `runOutsideDbContext` cannot fix that (it only re-routes the
// ALS lookup; the middleware's outer transaction stays open), so the action is
// now in SELF_MANAGED_DB_CONTEXT_ACTIONS and the handler opens its own
// org-scoped context AFTER the limiter has decided.
describe('elevation-requests ingest #1105 context discipline (#6130)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rateLimiter.mockResolvedValue({
      allowed: true,
      remaining: 599,
      resetAt: new Date(Date.now() + 60_000),
    });
    mockSelects([{ id: 'device-1', orgId: 'org-1', siteId: 'site-1' }]);
    pamMocks.evaluatePamBridge.mockResolvedValue({ match: null, auditMatches: [] });
    pamMocks.publishEvent.mockResolvedValue('evt-1');
    bridgeMocks.resolveElevationApprovers.mockResolvedValue(approverResolution([]));
    bridgeMocks.getUserPushTokens.mockResolvedValue([]);
    bridgeMocks.dispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 0, dispatched: 0, errors: 0 });
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ insert: db.insert }));
    lifecycleMocks.createPamDecisionIntent.mockImplementation(async (_tx: unknown, input: any) => ({
      actuationId: 'actuation-1',
      elevationRequestId: input.request.id,
      requestRevision: input.requestRevision,
      generation: 1,
      desiredState: input.decision === 'denied' ? 'cleanup' : 'active',
    }));
  });

  async function postIngest() {
    const app = buildApp();
    return app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });
  }

  it('checks the rate limit BEFORE opening any DB access context', async () => {
    const order: string[] = [];
    mocks.rateLimiter.mockImplementation(async () => {
      order.push('rateLimiter');
      return { allowed: true, remaining: 599, resetAt: new Date(Date.now() + 60_000) };
    });
    vi.mocked(withDbAccessContext).mockImplementation(async (_ctx: any, fn: any) => {
      order.push('withDbAccessContext');
      return fn();
    });
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    const res = await postIngest();

    expect(res.status).toBe(201);
    expect(order[0]).toBe('rateLimiter');
    expect(order).toContain('withDbAccessContext');
  });

  it('opens its own org-scoped context around the DB work (the middleware no longer does)', async () => {
    happyPathInsert([{ id: 'req-uuid', status: 'pending' }]);

    await postIngest();

    expect(vi.mocked(withDbAccessContext)).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'organization',
        orgId: 'org-1',
        accessibleOrgIds: ['org-1'],
        // Agents hold no partner-AXIS write access; currentPartnerId is the
        // read-only visibility axis the middleware used to supply.
        accessiblePartnerIds: [],
        currentPartnerId: 'partner-1',
      }),
      expect.any(Function),
    );
  });

  it('never opens a DB context when the limiter rejects the request', async () => {
    mocks.rateLimiter.mockResolvedValue({
      allowed: false,
      remaining: 0,
      resetAt: new Date(Date.now() + 60_000),
    });

    const res = await postIngest();

    expect(res.status).toBe(429);
    expect(vi.mocked(withDbAccessContext)).not.toHaveBeenCalled();
  });

  it('401s without opening a context when the agent token carries no org', async () => {
    const app = new Hono();
    app.use('/agents/*', async (c, next) => {
      // AgentAuthContext types orgId as required, so this shape is only
      // reachable at runtime (a middleware change, an extension mount). The
      // cast is the point of the test: prove the handler refuses rather than
      // building a vacuous RLS context that reads as a 404.
      (c as unknown as { set: (k: string, v: unknown) => void }).set('agent', {
        installIncarnation: 1,
        deviceId: 'device-1',
        agentId: 'agent-123',
        role: 'agent',
      });
      await next();
    });
    app.route('/agents', elevationRequestsRoutes);

    const res = await app.request('/agents/agent-123/elevation-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(goodPayload),
    });

    expect(res.status).toBe(401);
    expect(vi.mocked(withDbAccessContext)).not.toHaveBeenCalled();
  });
});
