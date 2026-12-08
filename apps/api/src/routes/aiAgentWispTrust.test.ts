/**
 * #12956 W02 Task 12 (R9, plan D8/D10, wave map C10) — routing, gates and
 * error mapping of `/ai/agents/wisp-trust`. The services are mocked; the real
 * reads, the real grant store and the real acknowledgement are proved in
 * __tests__/integration/wispTrustReport.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const {
  hasPermMock,
  loadReportMock,
  loadPageMock,
  acknowledgeMock,
  validateGrantMock,
  consumeGrantMock,
  epochsMock,
  insertValuesMock,
  markAuditMock,
  GrantNotFound,
  blockedMock,
  loadCanaryMock,
  order,
} = vi.hoisted(() => ({
  hasPermMock: vi.fn<(resource: string, action: string) => boolean>(() => true),
  loadReportMock: vi.fn(),
  loadPageMock: vi.fn(),
  acknowledgeMock: vi.fn(),
  validateGrantMock: vi.fn(async () => true),
  consumeGrantMock: vi.fn(async () => true),
  epochsMock: vi.fn(async () => ({ authEpoch: 3, mfaEpoch: 4 })),
  insertValuesMock: vi.fn(async (_values: Record<string, unknown>) => undefined),
  markAuditMock: vi.fn(),
  GrantNotFound: class GrantNotFound extends Error {},
  blockedMock: vi.fn(),
  loadCanaryMock: vi.fn(),
  order: [] as string[],
}));

vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  db: { insert: () => ({ values: insertValuesMock }) },
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  // The reader's own access context, recognisable in the loaders' arguments.
  dbAccessContextFromAuth: (auth: { user: { id: string } }) => ({ readerAccessOf: auth.user.id }),
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  // Imported by preAssignmentShared (for STEP_UP_REQUIRED_BODY); this router never uses it.
  requireMfa: () => async (_c: unknown, next: () => Promise<void>) => next(),
  // The real gate's behaviour: only an interactive user session passes.
  requireInteractiveSession: () => async (
    c: { get: (k: string) => { principal?: { kind: string } } | undefined; json: (body: unknown, status: number) => Response },
    next: () => Promise<void>,
  ) => (c.get('auth')?.principal?.kind === 'user_session' ? next() : c.json({ error: 'Interactive user session required' }, 403)),
  requirePermission: (resource: string, action: string) => async (
    c: { json: (body: unknown, status: number) => Response },
    next: () => Promise<void>,
  ) => (hasPermMock(resource, action) ? next() : c.json({ error: 'Permission denied' }, 403)),
}));

// trustReport.ts is imported for its real cursor parser only; its heavy
// imports are cut here.
vi.mock('../services/actionIntents/canonicalPolicyKey', () => ({ canonicalPolicyKey: (name: string) => name }));
vi.mock('../services/aiAgents/graduationService', () => ({ loadWispAssessmentGraduations: vi.fn() }));
vi.mock('../services/wisp/trustReport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/wisp/trustReport')>();
  return {
    parseWispSuspensionCursor: actual.parseWispSuspensionCursor,
    loadWispTrustReport: loadReportMock,
    loadWispSuspensionPage: loadPageMock,
  };
});
vi.mock('../services/wisp/trustActing', () => ({ WispReportGrantNotFoundError: GrantNotFound }));
vi.mock('../services/wisp/canaryReport', () => ({ loadWispCanaryReport: loadCanaryMock }));
vi.mock('../services/wisp/operationSuspension', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/wisp/operationSuspension')>()),
  acknowledgeWispAttempts: acknowledgeMock,
  readWispOperationBlocked: blockedMock,
  normalizeWispAckReason: (reason: string) => {
    const t = reason.trim();
    return t.length >= 1 && t.length <= 500 ? t : null;
  },
  WISP_ADVERSE_AT_PATTERN: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
}));
vi.mock('../services/mfaStepUpGrant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/mfaStepUpGrant')>();
  return {
    wispAcknowledgeResourceDigest: actual.wispAcknowledgeResourceDigest,
    validateStepUpGrant: validateGrantMock,
    consumeStepUpGrant: consumeGrantMock,
  };
});
vi.mock('../services/authEpochs', () => ({ getUserEpochs: epochsMock }));
vi.mock('../services/auditEvents', () => ({
  buildAuditLogParams: (_c: unknown, event: Record<string, unknown>) => ({ ...event, actorType: 'user' }),
}));
vi.mock('../services/auditRequestTracking', () => ({ markRequestAuditWritten: markAuditMock }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

import { wispAcknowledgeResourceDigest } from '../services/mfaStepUpGrant';
import { aiAgentWispTrustRoutes } from './aiAgentWispTrust';

const ORG_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ORG = '44444444-4444-4444-8444-444444444444';
const USER_ID = '77777777-7777-4777-8777-777777777777';
const SID = '88888888-8888-4888-8888-888888888888';
const GRANT = '99999999-9999-4999-8999-999999999999';
const INTENT_A = '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b';
const INTENT_B = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
const AT = '2026-12-01T10:11:12.123456Z';
const HEX_ORG = 'abcdef01-2345-4abc-8def-0123456789ab';

interface AuthOver {
  principal?: { kind: string };
  allowedSiteIds?: string[];
  canAccessOrg?: (id: string) => boolean;
  scope?: string;
  token?: { sid?: string };
}

function buildApp(over: AuthOver = {}): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      principal: { kind: 'user_session' },
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      partnerOrgAccess: null,
      accessibleOrgIds: [ORG_ID],
      user: { id: USER_ID, email: 'tech@example.com', name: 'Tech' },
      token: { sid: SID },
      canAccessOrg: (id: string) => id === ORG_ID,
      orgCondition: () => undefined,
      ...over,
    } as never);
    await next();
  });
  app.route('/ai/agents/wisp-trust', aiAgentWispTrustRoutes);
  return app;
}

const attempts = [
  { intentId: INTENT_A, kind: 'failed' as const, adverseAt: AT },
  { intentId: INTENT_B, kind: 'did_not_hold' as const, adverseAt: AT },
];
const body = (over: Record<string, unknown> = {}) => ({
  orgId: ORG_ID,
  opKey: 'manage_services:restart',
  attempts,
  reason: '  Checked the service; it is back.  ',
  stepUpGrantId: GRANT,
  ...over,
});
const post = (app: Hono, json: unknown) => app.request('/ai/agents/wisp-trust/acknowledge', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(json),
});

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  hasPermMock.mockImplementation(() => true);
  validateGrantMock.mockImplementation(async () => true);
  consumeGrantMock.mockImplementation(async () => {
    order.push('consume');
    return true;
  });
  epochsMock.mockImplementation(async () => ({ authEpoch: 3, mfaEpoch: 4 }));
  insertValuesMock.mockImplementation(async () => {
    order.push('audit');
  });
  acknowledgeMock.mockImplementation(async () => {
    order.push('acknowledge');
    return { acknowledged: [INTENT_A, INTENT_B].sort(), alreadyAcknowledged: [], stillSuspended: false };
  });
  // The grant is checked inside each report's own snapshot: the service throws.
  loadReportMock.mockImplementation(async (_orgId: string, _window: number, _executor: unknown, options?: { grantId?: string }) => {
    if (options?.grantId === FOREIGN_GRANT) throw new GrantNotFound();
    return { orgId: ORG_ID, windowDays: 30 };
  });
  loadPageMock.mockResolvedValue({ items: [], next: null });
  loadCanaryMock.mockImplementation(async (input: { grantId: string }) => {
    if (input.grantId === FOREIGN_GRANT) throw new GrantNotFound();
    return { orgId: ORG_ID, cohort: 0 };
  });
  blockedMock.mockImplementation(async () => {
    order.push('blocked');
    return { blocked: false, adverse: [], unconfirmed: [] };
  });
});

const REACHING_GRANT = '12121212-1212-4212-8212-121212121212';
const FOREIGN_GRANT = '13131313-1313-4313-8313-131313131313';

describe('GET /ai/agents/wisp-trust?grantId (W03b)', () => {
  it('a grant that reaches the org selects the acting line\'s grant', async () => {
    const res = await buildApp().request(`/ai/agents/wisp-trust?orgId=${ORG_ID}&grantId=${REACHING_GRANT}`);
    expect(res.status).toBe(200);
    expect(loadReportMock).toHaveBeenCalledWith(ORG_ID, 30, undefined, {
      reader: { userId: USER_ID }, access: { readerAccessOf: USER_ID }, grantId: REACHING_GRANT,
    });
  });

  it('a grant that does not reach the org (another partner, or none) is 404: the report refuses it in its own snapshot', async () => {
    const res = await buildApp().request(`/ai/agents/wisp-trust?orgId=${ORG_ID}&grantId=${FOREIGN_GRANT}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Grant not found', code: 'grant_not_found' });
    expect(loadReportMock).toHaveBeenCalledTimes(1);
  });

  it('any other report fault is not a 404', async () => {
    loadReportMock.mockRejectedValueOnce(new Error('read fault'));
    const res = await buildApp().request(`/ai/agents/wisp-trust?orgId=${ORG_ID}&grantId=${REACHING_GRANT}`);
    expect(res.status).toBe(500);
  });

  it('a malformed grantId is 400', async () => {
    expect((await buildApp().request(`/ai/agents/wisp-trust?orgId=${ORG_ID}&grantId=not-a-uuid`)).status).toBe(400);
    expect(loadReportMock).not.toHaveBeenCalled();
  });

  it('a site-restricted reader is withheld before the grant is looked at', async () => {
    const res = await buildApp({ allowedSiteIds: ['11111111-1111-4111-8111-111111111111'] })
      .request(`/ai/agents/wisp-trust?orgId=${ORG_ID}&grantId=${REACHING_GRANT}`);
    expect(await res.json()).toEqual({ data: { withheld: 'site_restricted' } });
    expect(loadReportMock).not.toHaveBeenCalled();
  });
});

describe('GET /ai/agents/wisp-trust/canary (W03b, B30)', () => {
  const FROM = '2026-11-01T00:00:00.000Z';
  const TO = '2026-11-15T00:00:00.000Z';
  const canary = (q: Record<string, string>, over: AuthOver = {}) =>
    buildApp(over).request(`/ai/agents/wisp-trust/canary?${new URLSearchParams(q).toString()}`);
  const q = (over: Record<string, string> = {}) => ({
    orgId: ORG_ID, opKey: 'manage_services:restart', grantId: REACHING_GRANT, from: FROM, to: TO, ...over,
  });

  it('returns the canary report in a data envelope for the org, operation, grant and window', async () => {
    const res = await canary(q());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { orgId: ORG_ID, cohort: 0 } });
    // Read in the reader's own context: the report is given the signed-in person.
    expect(loadCanaryMock).toHaveBeenCalledWith({
      orgId: ORG_ID, opKey: 'manage_services:restart', grantId: REACHING_GRANT, from: FROM, to: TO,
      auth: expect.objectContaining({ user: expect.objectContaining({ id: USER_ID }), scope: 'organization' }),
    });
  });

  it('needs ai_agents:read', async () => {
    hasPermMock.mockImplementation((resource, action) => !(resource === 'ai_agents' && action === 'read'));
    expect((await canary(q())).status).toBe(403);
    expect(loadCanaryMock).not.toHaveBeenCalled();
  });

  it('refuses an org the caller cannot reach', async () => {
    expect((await canary(q({ orgId: OTHER_ORG }))).status).toBe(403);
    expect(loadCanaryMock).not.toHaveBeenCalled();
  });

  it('a site-restricted reader gets withheld, as the trust report does; nothing is read', async () => {
    const res = await canary(q(), { allowedSiteIds: ['11111111-1111-4111-8111-111111111111'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { withheld: 'site_restricted' } });
    expect(loadCanaryMock).not.toHaveBeenCalled();
  });

  it('from must be before to', async () => {
    for (const bad of [q({ from: TO, to: FROM }), q({ from: FROM, to: FROM })]) {
      const res = await canary(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_window' });
    }
    expect(loadCanaryMock).not.toHaveBeenCalled();
  });

  it('at most 90 days: exactly 90 is read, a millisecond more is 400', async () => {
    expect((await canary(q({ from: '2026-08-01T00:00:00.000Z', to: '2026-10-30T00:00:00.000Z' }))).status).toBe(200);
    const res = await canary(q({ from: '2026-08-01T00:00:00.000Z', to: '2026-10-30T00:00:00.001Z' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'window_too_long' });
    expect(loadCanaryMock).toHaveBeenCalledTimes(1);
  });

  it('one precision: a bound finer than a millisecond is 400 invalid_window, never rounded one way for the check and another for the filter', async () => {
    for (const bad of [
      // A positive window shorter than a millisecond.
      q({ from: '2026-11-01T00:00:00.0001Z', to: '2026-11-01T00:00:00.0009Z' }),
      // 90 days and 0.9 ms, though both ends cut to the millisecond are exactly 90 days apart.
      q({ from: '2026-08-01T00:00:00.000Z', to: '2026-10-30T00:00:00.0009Z' }),
      q({ from: '2026-08-01T00:00:00.000001Z', to: '2026-10-30T00:00:00.000Z' }),
    ]) {
      const res = await canary(bad);
      expect(res.status, `${bad.from} .. ${bad.to}`).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_window' });
    }
    expect(loadCanaryMock).not.toHaveBeenCalled();
  });

  it('one precision: the bounds the service filters on (and echoes) are the validated instants in UTC milliseconds', async () => {
    // Trailing zero digits are the same instant; an offset is the same instant in UTC.
    const res = await canary(q({ from: '2026-11-01T02:00:00.000000+02:00', to: '2026-11-15T00:00:00.000000Z' }));
    expect(res.status).toBe(200);
    expect(loadCanaryMock).toHaveBeenCalledWith(expect.objectContaining({ from: FROM, to: TO }));
  });

  it('a grant that does not reach the org is 404; a missing or malformed grant, operation or time is 400', async () => {
    const res = await canary(q({ grantId: FOREIGN_GRANT }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'grant_not_found' });
    const { grantId: _g, ...noGrant } = q();
    const { opKey: _o, ...noOp } = q();
    for (const bad of [noGrant, noOp, q({ grantId: 'nope' }), q({ from: 'yesterday' }), q({ to: '2026-13-01T00:00:00Z' })]) {
      expect((await canary(bad)).status).toBe(400);
    }
    expect(loadCanaryMock).toHaveBeenCalledTimes(1); // the foreign grant only: refused inside the report's snapshot
  });

  it('an organization caller may omit orgId', async () => {
    const { orgId: _org, ...rest } = q();
    expect((await canary(rest)).status).toBe(200);
    expect(loadCanaryMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_ID }));
  });
});

describe('GET /ai/agents/wisp-trust', () => {
  it('returns the report in a data envelope, for the requested window, read for the signed-in person', async () => {
    const res = await buildApp().request(`/ai/agents/wisp-trust?orgId=${ORG_ID}&window=7`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { orgId: ORG_ID, windowDays: 30 } });
    // Whether a promotion can be requested is said for the person reading.
    // Read in the reader's own access context.
    expect(loadReportMock).toHaveBeenCalledWith(ORG_ID, 7, undefined, { reader: { userId: USER_ID }, access: { readerAccessOf: USER_ID } });
  });

  it('defaults the window to 30 days and refuses any other window', async () => {
    await buildApp().request(`/ai/agents/wisp-trust?orgId=${ORG_ID}`);
    expect(loadReportMock).toHaveBeenCalledWith(ORG_ID, 30, undefined, { reader: { userId: USER_ID }, access: { readerAccessOf: USER_ID } });
    expect((await buildApp().request(`/ai/agents/wisp-trust?orgId=${ORG_ID}&window=14`)).status).toBe(400);
  });

  it('needs ai_agents:read', async () => {
    hasPermMock.mockImplementation((resource, action) => !(resource === 'ai_agents' && action === 'read'));
    expect((await buildApp().request(`/ai/agents/wisp-trust?orgId=${ORG_ID}`)).status).toBe(403);
    expect(loadReportMock).not.toHaveBeenCalled();
  });

  it('refuses an org the caller cannot reach', async () => {
    const res = await buildApp().request(`/ai/agents/wisp-trust?orgId=${OTHER_ORG}`);
    expect(res.status).toBe(403);
    expect(loadReportMock).not.toHaveBeenCalled();
  });

  it('site-restricted caller sees no device names: the whole report is withheld, nothing is read', async () => {
    const res = await buildApp({ allowedSiteIds: ['11111111-1111-4111-8111-111111111111'] })
      .request(`/ai/agents/wisp-trust?orgId=${ORG_ID}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { withheld: 'site_restricted' } });
    expect(loadReportMock).not.toHaveBeenCalled();
  });

  it('a system-scope reader naming an upper-case org id reads (and is answered for) the lower-case id', async () => {
    loadReportMock.mockImplementation(async (orgId: string, windowDays: number) => ({ orgId, windowDays }));
    const res = await buildApp({ scope: 'system', canAccessOrg: () => true })
      .request(`/ai/agents/wisp-trust?orgId=${HEX_ORG.toUpperCase()}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { orgId: HEX_ORG, windowDays: 30 } });
    expect(loadReportMock).toHaveBeenCalledWith(HEX_ORG, 30, undefined, expect.anything());
  });

  it('an organization caller may omit orgId; a partner caller must name it', async () => {
    await buildApp().request('/ai/agents/wisp-trust');
    expect(loadReportMock).toHaveBeenCalledWith(ORG_ID, 30, undefined, expect.anything());
    const res = await buildApp({ scope: 'partner' }).request('/ai/agents/wisp-trust');
    expect(res.status).toBe(400);
  });
});

describe('GET /ai/agents/wisp-trust/suspensions', () => {
  it('returns one page in a data envelope; the cursor is `<adverseAt>|<intentId>`', async () => {
    loadPageMock.mockResolvedValue({ items: [], next: { adverseAt: AT, intentId: INTENT_A } });
    const res = await buildApp().request(
      `/ai/agents/wisp-trust/suspensions?orgId=${ORG_ID}&cursor=${encodeURIComponent(`${AT}|${INTENT_A}`)}`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { items: [], next: { adverseAt: AT, intentId: INTENT_A } } });
    expect(loadPageMock).toHaveBeenCalledWith(ORG_ID, { adverseAt: AT, intentId: INTENT_A });
  });

  it('starts at the beginning without a cursor', async () => {
    await buildApp().request(`/ai/agents/wisp-trust/suspensions?orgId=${ORG_ID}`);
    expect(loadPageMock).toHaveBeenCalledWith(ORG_ID, null);
  });

  it('a malformed cursor is 400, before any read', async () => {
    const res = await buildApp().request(`/ai/agents/wisp-trust/suspensions?orgId=${ORG_ID}&cursor=${encodeURIComponent(`${AT}|nope`)}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_cursor' });
    expect(loadPageMock).not.toHaveBeenCalled();
  });

  it('a cursor with an impossible date is 400 invalid_cursor, before any read', async () => {
    for (const at of ['2026-99-99T00:00:00.000000Z', '2026-02-30T00:00:00.000000Z', '2026-12-01T24:00:00.000000Z']) {
      const res = await buildApp().request(`/ai/agents/wisp-trust/suspensions?orgId=${ORG_ID}&cursor=${encodeURIComponent(`${at}|${INTENT_A}`)}`);
      expect(res.status, at).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_cursor' });
    }
    expect(loadPageMock).not.toHaveBeenCalled();
  });

  it('a system-scope reader naming an upper-case org id reads (and is answered for) the lower-case id', async () => {
    const app = buildApp({ scope: 'system', canAccessOrg: () => true });
    await app.request(`/ai/agents/wisp-trust/suspensions?orgId=${HEX_ORG.toUpperCase()}`);
    expect(loadPageMock).toHaveBeenCalledWith(HEX_ORG, null);
  });

  it('site-restricted caller sees no device names: withheld before the page is read', async () => {
    const res = await buildApp({ allowedSiteIds: [] }).request(`/ai/agents/wisp-trust/suspensions?orgId=${ORG_ID}`);
    expect(await res.json()).toEqual({ data: { withheld: 'site_restricted' } });
    expect(loadPageMock).not.toHaveBeenCalled();
  });

  it('refuses an org the caller cannot reach', async () => {
    expect((await buildApp().request(`/ai/agents/wisp-trust/suspensions?orgId=${OTHER_ORG}`)).status).toBe(403);
    expect(loadPageMock).not.toHaveBeenCalled();
  });
});

describe('POST /ai/agents/wisp-trust/acknowledge', () => {
  it('W03b (B22): an attempt shown as unconfirmed is acknowledged under a grant bound to that kind', async () => {
    const shown = [{ intentId: INTENT_A, kind: 'unconfirmed' as const, adverseAt: AT }];
    const res = await post(buildApp(), body({ attempts: shown }));
    expect(res.status).toBe(200);
    expect(acknowledgeMock).toHaveBeenCalledWith(expect.objectContaining({ attempts: shown }), expect.anything());
    expect(validateGrantMock).toHaveBeenCalledWith(GRANT, expect.objectContaining({
      resourceDigest: wispAcknowledgeResourceDigest({ orgId: ORG_ID, opKey: 'manage_services:restart', attempts: shown, reason: body().reason }),
    }));
    // Any other kind is still refused.
    expect((await post(buildApp(), body({ attempts: [{ intentId: INTENT_A, kind: 'adverse', adverseAt: AT }] }))).status).toBe(400);
  });

  it('acknowledges under a grant bound to exactly what was shown, consumes it, audits once, in one transaction', async () => {
    const res = await post(buildApp(), body());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { acknowledged: [INTENT_A, INTENT_B].sort(), alreadyAcknowledged: [], stillSuspended: false },
    });
    const binding = {
      userId: USER_ID,
      operation: 'wisp_acknowledge_failures',
      authEpoch: 3,
      mfaEpoch: 4,
      sid: SID,
      resourceDigest: wispAcknowledgeResourceDigest({ orgId: ORG_ID, opKey: 'manage_services:restart', attempts, reason: body().reason }),
    };
    expect(validateGrantMock).toHaveBeenCalledWith(GRANT, binding);
    expect(consumeGrantMock).toHaveBeenCalledWith(GRANT, binding);
    expect(acknowledgeMock).toHaveBeenCalledWith(
      { orgId: ORG_ID, opKey: 'manage_services:restart', attempts, userId: USER_ID, reason: body().reason },
      expect.anything(),
    );
    expect(order).toEqual(['acknowledge', 'consume', 'audit']);
    expect(insertValuesMock).toHaveBeenCalledTimes(1);
    expect(insertValuesMock.mock.calls[0]![0]).toMatchObject({
      orgId: ORG_ID,
      partnerId: null,
      action: 'wisp.failures.acknowledged',
      resourceType: 'action_intent',
      actorId: USER_ID,
    });
    expect(markAuditMock).toHaveBeenCalledTimes(1);
  });

  it('stillSuspended is the service\'s answer (the full blocking rule, read under its operation lock), returned and audited as is', async () => {
    // The acknowledged attempts were the last adverse ones, but an attempt Wisp
    // could not confirm is still open: the service says unattended work stays held.
    acknowledgeMock.mockImplementationOnce(async () => {
      order.push('acknowledge');
      return { acknowledged: [INTENT_A, INTENT_B].sort(), alreadyAcknowledged: [], stillSuspended: true };
    });
    const res = await post(buildApp(), body());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { acknowledged: [INTENT_A, INTENT_B].sort(), alreadyAcknowledged: [], stillSuspended: true },
    });
    expect(blockedMock).not.toHaveBeenCalled();
    expect(order).toEqual(['acknowledge', 'consume', 'audit']);
    expect(insertValuesMock.mock.calls[0]![0]).toMatchObject({ details: expect.objectContaining({ stillSuspended: true }) });
  });

  it('password-only session refused: no grant is 403 STEP_UP_REQUIRED and nothing is acknowledged', async () => {
    const res = await post(buildApp(), body({ stepUpGrantId: undefined }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it('a grant that does not bind these attempts is 403 STEP_UP_REQUIRED', async () => {
    validateGrantMock.mockImplementation(async () => false);
    const res = await post(buildApp(), body());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it('a grant spent between the check and the write is 403 and leaves nothing behind', async () => {
    consumeGrantMock.mockImplementation(async () => false);
    const res = await post(buildApp(), body());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
    expect(insertValuesMock).not.toHaveBeenCalled();
    expect(markAuditMock).not.toHaveBeenCalled();
  });

  it('a personal API key is refused before anything is read', async () => {
    const res = await post(buildApp({ principal: { kind: 'api_key' } }), body());
    expect(res.status).toBe(403);
    expect(validateGrantMock).not.toHaveBeenCalled();
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it('a system-scope session is refused 403 system_scope_cannot_acknowledge, before any step-up is asked for', async () => {
    const system = buildApp({ scope: 'system', canAccessOrg: () => true });
    for (const json of [body({ stepUpGrantId: undefined }), body()]) {
      const res = await post(system, json);
      expect(res.status).toBe(403);
      const answer = await res.json() as { code?: string; error?: string };
      expect(answer.code).toBe('system_scope_cannot_acknowledge');
      expect(answer.error).toMatch(/organization or partner session/);
    }
    expect(epochsMock).not.toHaveBeenCalled();
    expect(validateGrantMock).not.toHaveBeenCalled();
    expect(acknowledgeMock).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('control: a partner-scope session is not refused by the system-scope gate', async () => {
    const res = await post(buildApp({ scope: 'partner', canAccessOrg: () => true }), body());
    expect(res.status).toBe(200);
    expect(acknowledgeMock).toHaveBeenCalledTimes(1);
  });

  it('needs ai_agents:write', async () => {
    hasPermMock.mockImplementation((resource, action) => !(resource === 'ai_agents' && action === 'write'));
    expect((await post(buildApp(), body())).status).toBe(403);
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it('refuses an org the caller cannot reach, and a site-restricted caller', async () => {
    expect((await post(buildApp(), body({ orgId: OTHER_ORG }))).status).toBe(403);
    expect((await post(buildApp({ allowedSiteIds: ['11111111-1111-4111-8111-111111111111'] }), body())).status).toBe(403);
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it('more than 50 attempts is 400 too_many, before the grant is looked at', async () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      intentId: `6f1c2a34-5b6d-4e7f-8a9b-${String(i).padStart(12, '0')}`,
      kind: 'failed',
      adverseAt: AT,
    }));
    const res = await post(buildApp(), body({ attempts: many }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'too_many' });
    expect(validateGrantMock).not.toHaveBeenCalled();
  });

  it('an attempt that changed since the page rendered is 409 not_as_shown; the grant is not spent and nothing is audited', async () => {
    acknowledgeMock.mockImplementation(async () => ({ refused: 'not_as_shown' }));
    const res = await post(buildApp(), body());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'not_as_shown' });
    expect(consumeGrantMock).not.toHaveBeenCalled();
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('an attempt of another operation is 400 wrong_operation', async () => {
    acknowledgeMock.mockImplementation(async () => ({ refused: 'wrong_operation' }));
    const res = await post(buildApp(), body());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'wrong_operation' });
  });

  it('an audit row that cannot be written fails the request (500) and is not reported as written', async () => {
    insertValuesMock.mockImplementation(async () => {
      throw new Error('audit insert failed');
    });
    const res = await post(buildApp(), body());
    expect(res.status).toBe(500);
    expect(markAuditMock).not.toHaveBeenCalled();
  });

  it('refuses a malformed body (bad adverse time, blank reason)', async () => {
    expect((await post(buildApp(), body({ attempts: [{ ...attempts[0], adverseAt: '2026-12-01T10:11:12.123Z' }] }))).status).toBe(400);
    expect((await post(buildApp(), body({ reason: '   ' }))).status).toBe(400);
    expect((await post(buildApp(), body({ attempts: [] }))).status).toBe(400);
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });
});
