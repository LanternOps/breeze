import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../middleware/auth';

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  isInteractiveUserSession: (a: { principal?: { kind?: string } }) => a.principal?.kind === 'user_session',
  // Stamps the checked permission so a deleted/mis-pointed gate fails the route's own assertion.
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    c.header('X-Test-Permission-Checked', `${resource}:${action}`);
    const a = c.get('auth') as { denyAll?: boolean; deny?: string[] } | undefined;
    if (a?.denyAll || a?.deny?.includes(`${resource}:${action}`)) return c.json({ error: 'Forbidden' }, 403);
    return next();
  }),
  // A session without satisfied MFA is refused the way the real gate refuses it.
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    c.header('X-Test-Mfa-Checked', '1');
    const a = c.get('auth') as { mfaUnsatisfied?: boolean } | undefined;
    if (a?.mfaUnsatisfied) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    return next();
  }),
}));
// A fake SQL boundary for the one service the read-ceiling tests run for real
// (services/flows/webhook/deliveries): each awaited query yields the next
// queued result. Every other service is mocked, so nothing else reaches it.
const dbh = vi.hoisted(() => ({ results: [] as unknown[][], queries: 0 }));
vi.mock('../db', () => {
  const chain = (): unknown => {
    dbh.queries += 1;
    const proxy: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then') {
          const value = dbh.results.shift() ?? [];
          return (res: (v: unknown) => void) => Promise.resolve(value).then(res);
        }
        return () => proxy;
      },
    });
    return proxy;
  };
  return {
    db: { select: chain, insert: chain, update: chain, execute: async () => [] },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: () => { throw new Error('the delivery log read must stay in the caller context'); },
    getCurrentDbAccessContext: () => ({ scope: 'organization' }),
  };
});
vi.mock('../services/flows/service', () => ({ listFlows: vi.fn(), getFlow: vi.fn() }));
vi.mock('../services/flows/versions', () => ({ enableFlow: vi.fn(), disableFlow: vi.fn() }));
vi.mock('../services/flows/archive', () => ({ archiveFlow: vi.fn(), unarchiveFlow: vi.fn() }));
vi.mock('../services/flows/webhook/secret', () => ({ createOrRotateWebhookSecret: vi.fn() }));
vi.mock('../services/flows/webhook/deliveries', () => ({ listWebhookDeliveries: vi.fn() }));
// The limits routes have their own suite (flowLimits.test.ts); here only the
// registration order matters, so the stub answers a sentinel status.
vi.mock('./flowLimits', () => ({
  registerFlowLimitsRoutes: vi.fn((app: { get: (p: string, h: (c: any) => unknown) => void }) => {
    app.get('/limits', (c: any) => c.json({ stub: true }, 299));
  }),
}));
vi.mock('../services/flows/runService', () => ({
  startManualRun: vi.fn(),
  cancelFlowRun: vi.fn(),
  listFlowRuns: vi.fn(),
  getFlowRun: vi.fn(),
  getFlowRunStep: vi.fn(),
}));

import { authMiddleware } from '../middleware/auth';
import { getFlow, listFlows } from '../services/flows/service';
import { archiveFlow, unarchiveFlow } from '../services/flows/archive';
import { enableFlow, disableFlow } from '../services/flows/versions';
import { startManualRun, cancelFlowRun, listFlowRuns, getFlowRun, getFlowRunStep } from '../services/flows/runService';
import { createOrRotateWebhookSecret } from '../services/flows/webhook/secret';
import { listWebhookDeliveries } from '../services/flows/webhook/deliveries';
import { registerFlowLimitsRoutes } from './flowLimits';
import { encodeFlowRunsCursor } from '../services/flows/runsCursor';
import { flowsRoutes } from './flows';

const FLOW_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '33333333-3333-4333-8333-333333333333';

function setAuth(auth: Partial<AuthContext> & { denyAll?: boolean; deny?: string[] }) {
  vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
    c.set('auth', auth);
    return next();
  });
}

describe('flows routes', () => {
  beforeEach(() => {
    vi.stubEnv('FLOWS_ENABLED', 'true');
    setAuth({ scope: 'organization', orgId: ORG_ID } as Partial<AuthContext>);
    vi.mocked(listFlows).mockReset().mockResolvedValue({ flows: [], total: 0 });
    vi.mocked(getFlow).mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('404s with the flag off, without reaching the service', async () => {
    vi.stubEnv('FLOWS_ENABLED', 'false');
    const res = await flowsRoutes.request('/');
    expect(res.status).toBe(404);
    expect((await flowsRoutes.request(`/${FLOW_ID}`)).status).toBe(404);
    expect(listFlows).not.toHaveBeenCalled();
    expect(getFlow).not.toHaveBeenCalled();
  });

  it('403 without automations.read', async () => {
    setAuth({ scope: 'organization', denyAll: true } as never);
    const res = await flowsRoutes.request('/');
    expect(res.status).toBe(403);
    expect(res.headers.get('X-Test-Permission-Checked')).toBe('automations:read');
    expect(listFlows).not.toHaveBeenCalled();
  });

  it('list passes orgId, status, limit and offset', async () => {
    const res = await flowsRoutes.request(`/?orgId=${ORG_ID}&status=draft&limit=10&offset=20`);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Test-Permission-Checked')).toBe('automations:read');
    expect(await res.json()).toEqual({ flows: [], total: 0 });
    expect(listFlows).toHaveBeenCalledWith(expect.anything(), { orgId: ORG_ID, status: 'draft', limit: 10, offset: 20 });
  });

  it('list rejects a bad status / non-uuid orgId', async () => {
    expect((await flowsRoutes.request('/?status=running')).status).toBe(400);
    expect((await flowsRoutes.request('/?orgId=nope')).status).toBe(400);
  });

  it('detail 404s when the service returns null', async () => {
    vi.mocked(getFlow).mockResolvedValue(null);
    const res = await flowsRoutes.request(`/${FLOW_ID}`);
    expect(res.status).toBe(404);
    expect(res.headers.get('X-Test-Permission-Checked')).toBe('automations:read');
  });

  it('detail returns the flow and its live validation', async () => {
    const payload = { flow: { id: FLOW_ID }, validation: { valid: false, issues: [{ code: 'tool_not_found' }] } };
    vi.mocked(getFlow).mockResolvedValue(payload as never);
    const res = await flowsRoutes.request(`/${FLOW_ID}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(payload);
  });

  it('GET /limits reaches the flow limits route, not the /:id uuid param (W05 #5220)', async () => {
    const res = await flowsRoutes.request('/limits');
    expect(registerFlowLimitsRoutes).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(299);
    expect(getFlow).not.toHaveBeenCalled();
  });

  it('detail rejects a non-uuid id', async () => {
    expect((await flowsRoutes.request('/not-a-uuid')).status).toBe(400);
    expect(getFlow).not.toHaveBeenCalled();
  });

  describe('W04 run routes', () => {
    const RUN_ID = '44444444-4444-4444-8444-444444444444';
    const STEP_ID = '55555555-5555-4555-8555-555555555555';
    const allServices = () => [enableFlow, disableFlow, archiveFlow, unarchiveFlow, startManualRun, cancelFlowRun, listFlowRuns, getFlowRun, getFlowRunStep];
    const post = (path: string, body?: unknown) =>
      flowsRoutes.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

    beforeEach(() => {
      for (const f of allServices()) vi.mocked(f as any).mockReset();
    });

    const routes: Array<[string, string, () => Response | Promise<Response>]> = [
      ['POST /:id/enable', 'automations:write', () => post(`/${FLOW_ID}/enable`, { expectedVersion: 1 })],
      ['POST /:id/disable', 'automations:write', () => post(`/${FLOW_ID}/disable`)],
      ['POST /:id/archive', 'automations:write', () => post(`/${FLOW_ID}/archive`)],
      ['POST /:id/unarchive', 'automations:write', () => post(`/${FLOW_ID}/unarchive`)],
      ['POST /:id/runs', 'automations:write', () => post(`/${FLOW_ID}/runs`, {})],
      ['GET /:id/runs', 'automations:read', () => flowsRoutes.request(`/${FLOW_ID}/runs`)],
      ['GET /runs/:runId', 'automations:read', () => flowsRoutes.request(`/runs/${RUN_ID}`)],
      ['GET step', 'automations:read', () => flowsRoutes.request(`/runs/${RUN_ID}/steps/${STEP_ID}`)],
      ['POST cancel', 'automations:write', () => post(`/runs/${RUN_ID}/cancel`)],
    ];

    it.each(routes)('%s 404s with the flag off, after auth', async (_n, _p, call) => {
      vi.stubEnv('FLOWS_ENABLED', 'false');
      expect((await call()).status).toBe(404);
      vi.mocked(authMiddleware).mockImplementation((c: any) => c.json({ error: 'Unauthorized' }, 401));
      expect((await call()).status).toBe(401);
      for (const f of allServices()) expect(f).not.toHaveBeenCalled();
    });

    it.each(routes)('%s 403s without its permission', async (_n, perm, call) => {
      setAuth({ scope: 'organization', orgId: ORG_ID, deny: [perm] } as never);
      expect((await call()).status).toBe(403);
      for (const f of allServices()) expect(f).not.toHaveBeenCalled();
    });

    const writeRoutes = routes.filter(([, perm]) => perm === 'automations:write');

    it('there are exactly six write routes (enable, disable, archive, unarchive, run, cancel)', () => {
      expect(writeRoutes.map(([n]) => n)).toEqual(['POST /:id/enable', 'POST /:id/disable', 'POST /:id/archive', 'POST /:id/unarchive', 'POST /:id/runs', 'POST cancel']);
    });

    it.each(writeRoutes)('%s 403s MFA_REQUIRED for a session without satisfied MFA', async (_n, _p, call) => {
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'user_session' }, mfaUnsatisfied: true } as never);
      const res = await call();
      expect(res.status).toBe(403);
      expect(res.headers.get('X-Test-Permission-Checked')).toBe('automations:write');
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      for (const f of allServices()) expect(f).not.toHaveBeenCalled();
    });

    it.each(routes.filter(([, perm]) => perm === 'automations:read'))('%s (a read) never asks for MFA', async (_n, _p, call) => {
      setAuth({ scope: 'organization', orgId: ORG_ID, mfaUnsatisfied: true } as never);
      vi.mocked(listFlowRuns).mockResolvedValue({ runs: [], total: 0, newer: 0, startCursor: null, nextCursor: null });
      vi.mocked(getFlowRun).mockResolvedValue({ id: RUN_ID, steps: [] } as never);
      vi.mocked(getFlowRunStep).mockResolvedValue({ id: STEP_ID } as never);
      const res = await call();
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Test-Mfa-Checked')).toBeNull();
    });

    it('write routes are stamped automations:write', async () => {
      vi.mocked(disableFlow).mockResolvedValue({ ok: true, cancelledRuns: 2 });
      const res = await post(`/${FLOW_ID}/disable`);
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Test-Permission-Checked')).toBe('automations:write');
      expect(await res.json()).toEqual({ ok: true, cancelledRuns: 2 });
    });

    it('enable success returns 200 with the result', async () => {
      vi.mocked(enableFlow).mockResolvedValue({ ok: true, flow: { id: FLOW_ID }, publication: { id: 'p', publicationSeq: 1, definitionVersion: 1 } } as never);
      const res = await post(`/${FLOW_ID}/enable`, { expectedVersion: 3, preApprovedStepIds: ['a'] });
      expect(res.status).toBe(200);
      expect(enableFlow).toHaveBeenCalledWith(expect.anything(), FLOW_ID, { expectedVersion: 3, preApprovedStepIds: ['a'] });
    });

    it('enable rejects a bad body', async () => {
      expect((await post(`/${FLOW_ID}/enable`, {})).status).toBe(400);
      expect(enableFlow).not.toHaveBeenCalled();
    });

    it.each([
      ['flow_not_found', 404], ['version_conflict', 409], ['already_enabled', 409], ['slug_unavailable', 409],
      ['partner_wide_forbidden', 403], ['interactive_session_required', 403], ['delegation_scope_restricted', 403],
      ['event_dispatch_not_durable', 422], ['foreach_concurrency_not_available', 422], ['webhook_secret_missing', 422],
      // W06 (#5221) B3: a shadow conversion's draft is enabled only by the switch.
      ['flow_conversion_not_switched', 409],
      ['flow_archived', 409],
    ])('enable maps %s to %i', async (error, status) => {
      vi.mocked(enableFlow).mockResolvedValue({ ok: false, error } as never);
      const res = await post(`/${FLOW_ID}/enable`, { expectedVersion: 1 });
      expect(res.status).toBe(status);
      expect((await res.json()).error).toBe(error);
    });

    it('enable maps invalid / permission_missing / pre_approval_not_eligible to 422 with details', async () => {
      vi.mocked(enableFlow).mockResolvedValueOnce({ ok: false, error: 'invalid', validation: { valid: false, issues: [] } } as never);
      let res = await post(`/${FLOW_ID}/enable`, { expectedVersion: 1 });
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: 'invalid', validation: { valid: false, issues: [] } });
      vi.mocked(enableFlow).mockResolvedValueOnce({ ok: false, error: 'permission_missing', missing: [{ stepId: 's', permission: 'x:y' }] } as never);
      res = await post(`/${FLOW_ID}/enable`, { expectedVersion: 1 });
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: 'permission_missing', missing: [{ stepId: 's', permission: 'x:y' }] });
      vi.mocked(enableFlow).mockResolvedValueOnce({ ok: false, error: 'pre_approval_not_eligible', stepId: 's', reason: 'r' } as never);
      res = await post(`/${FLOW_ID}/enable`, { expectedVersion: 1 });
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: 'pre_approval_not_eligible', stepId: 's', reason: 'r' });
    });

    it.each([['flow_not_found', 404], ['not_enabled', 409], ['partner_wide_forbidden', 403], ['delegation_scope_restricted', 403]])('disable maps %s to %i', async (error, status) => {
      vi.mocked(disableFlow).mockResolvedValue({ ok: false, error } as never);
      expect((await post(`/${FLOW_ID}/disable`)).status).toBe(status);
    });

    // Archive (#14905)
    it.each([['archive', archiveFlow], ['unarchive', unarchiveFlow]] as const)('%s answers 200 with the result and maps every refusal', async (verb, service) => {
      vi.mocked(service).mockResolvedValueOnce({ ok: true, changed: true, archivedAt: null });
      const res = await post(`/${FLOW_ID}/${verb}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Test-Permission-Checked')).toBe('automations:write');
      expect(await res.json()).toEqual({ ok: true, changed: true, archivedAt: null });
      expect(service).toHaveBeenCalledWith(expect.anything(), FLOW_ID);
      const refusals = [
        ['flow_not_found', 404], ['partner_wide_forbidden', 403], ['delegation_scope_restricted', 403],
        ...(verb === 'archive' ? [['flow_not_disabled', 409], ['flow_has_no_history', 409]] as const : []),
      ] as const;
      for (const [error, status] of refusals) {
        vi.mocked(service).mockResolvedValueOnce({ ok: false, error } as never);
        const refused = await post(`/${FLOW_ID}/${verb}`);
        expect(refused.status, error).toBe(status);
        expect(await refused.json()).toEqual({ error });
      }
    });

    it('POST runs returns 202 with runId and uses ui for an interactive session', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'user_session' } } as never);
      vi.mocked(startManualRun).mockResolvedValue({ ok: true, runId: RUN_ID, duplicate: false, preApprovalsHonored: true });
      const res = await post(`/${FLOW_ID}/runs`, { inputs: { a: 1 } });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ runId: RUN_ID, duplicate: false, preApprovalsHonored: true });
      expect(startManualRun).toHaveBeenCalledWith(expect.anything(), FLOW_ID, { inputs: { a: 1 } }, 'ui');
    });

    it('POST runs uses api for a non-session principal', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'api_key' } } as never);
      vi.mocked(startManualRun).mockResolvedValue({ ok: true, runId: RUN_ID, duplicate: true, preApprovalsHonored: false });
      expect((await post(`/${FLOW_ID}/runs`, {})).status).toBe(202);
      expect(vi.mocked(startManualRun).mock.calls[0]![3]).toBe('api');
    });

    it.each([
      ['flow_not_found', 404], ['not_enabled', 409], ['not_manual', 409], ['org_required', 422], ['org_forbidden', 403],
      ['interactive_user_required', 403], ['delegation_scope_restricted', 403], ['flow_queue_full', 429],
      ['flow_monthly_cap_reached', 429], ['owner_monthly_cap_reached', 429],
    ])('POST runs maps %s to %i', async (error, status) => {
      vi.mocked(startManualRun).mockResolvedValue({ ok: false, error } as never);
      const res = await post(`/${FLOW_ID}/runs`, {});
      expect(res.status).toBe(status);
      expect((await res.json()).error).toBe(error);
    });

    it('POST runs maps inputs_invalid and permission_missing to 422 with details', async () => {
      vi.mocked(startManualRun).mockResolvedValueOnce({ ok: false, error: 'inputs_invalid', issues: [{ name: 'a', message: 'bad' }] });
      let res = await post(`/${FLOW_ID}/runs`, {});
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: 'inputs_invalid', issues: [{ name: 'a', message: 'bad' }] });
      vi.mocked(startManualRun).mockResolvedValueOnce({ ok: false, error: 'permission_missing', missing: [{ stepId: 's', permission: 'x:y' }] });
      res = await post(`/${FLOW_ID}/runs`, {});
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: 'permission_missing', missing: [{ stepId: 's', permission: 'x:y' }] });
    });

    it('GET /:id/runs passes filters and validates them', async () => {
      vi.mocked(listFlowRuns).mockResolvedValue({ runs: [], total: 0, newer: 0, startCursor: null, nextCursor: null });
      const res = await flowsRoutes.request(`/${FLOW_ID}/runs?status=failed&orgId=${ORG_ID}&limit=50&offset=5`);
      expect(res.status).toBe(200);
      expect(listFlowRuns).toHaveBeenCalledWith(expect.anything(), { flowId: FLOW_ID, orgId: ORG_ID, status: 'failed', limit: 50, offset: 5 });
      expect((await flowsRoutes.request(`/${FLOW_ID}/runs?limit=101`)).status).toBe(400);
      expect((await flowsRoutes.request(`/${FLOW_ID}/runs?status=bogus`)).status).toBe(400);
    });

    it('GET /:id/runs leaves the count out only on skipCount=true', async () => {
      vi.mocked(listFlowRuns).mockResolvedValue({ runs: [], total: null, newer: null, startCursor: null, nextCursor: null });
      const asked = async (query: string) => {
        vi.mocked(listFlowRuns).mockClear();
        const res = await flowsRoutes.request(`/${FLOW_ID}/runs${query}`);
        return { status: res.status, body: await res.json(), skipCount: vi.mocked(listFlowRuns).mock.calls[0]?.[1].skipCount };
      };
      expect(await asked('?skipCount=true')).toMatchObject({ status: 200, skipCount: true, body: { total: null, newer: null } });
      expect((await asked('')).skipCount).toBeFalsy();
      expect((await asked('?skipCount=false')).skipCount).toBeFalsy();
      expect(await asked('?skipCount=1')).toMatchObject({ status: 400, skipCount: undefined });
    });

    it('GET /:id/runs takes a cursor, and refuses one it cannot read or one beside an offset', async () => {
      const page = { runs: [], total: 0, newer: 0, startCursor: null, nextCursor: null };
      vi.mocked(listFlowRuns).mockResolvedValue(page);
      const key = { t: '2026-10-20T02:00:00.123456Z', id: RUN_ID };
      const res = await flowsRoutes.request(`/${FLOW_ID}/runs?limit=50&cursor=${encodeFlowRunsCursor(key)}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(page);
      expect(vi.mocked(listFlowRuns).mock.calls[0]![1]).toMatchObject({ flowId: FLOW_ID, limit: 50, cursor: { ...key, from: false } });
      vi.mocked(listFlowRuns).mockClear();
      expect((await flowsRoutes.request(`/${FLOW_ID}/runs?cursor=bogus`)).status).toBe(400);
      expect((await flowsRoutes.request(`/${FLOW_ID}/runs?cursor=`)).status).toBe(400);
      expect((await flowsRoutes.request(`/${FLOW_ID}/runs?offset=5&cursor=${encodeFlowRunsCursor(key)}`)).status).toBe(400);
      expect(listFlowRuns).not.toHaveBeenCalled();
    });

    it('GET /runs/:runId is not captured by /:id and requests body-less detail', async () => {
      vi.mocked(getFlowRun).mockResolvedValue({ id: RUN_ID, steps: [{ id: STEP_ID, hasBody: true }] } as never);
      const res = await flowsRoutes.request(`/runs/${RUN_ID}`);
      expect(res.status).toBe(200);
      expect(getFlow).not.toHaveBeenCalled();
      expect(getFlowRun).toHaveBeenCalledWith(expect.anything(), RUN_ID, { stepBodies: 'none' });
      const body = await res.json();
      expect(body.steps[0]).not.toHaveProperty('renderedInput');
      expect(body.steps[0]).not.toHaveProperty('output');
    });

    it('GET /runs/:runId 404s for a run the caller cannot see', async () => {
      vi.mocked(getFlowRun).mockResolvedValue(null);
      expect((await flowsRoutes.request(`/runs/${RUN_ID}`)).status).toBe(404);
    });

    it('step route returns bodies; 404 when the service returns null (other org)', async () => {
      vi.mocked(getFlowRunStep).mockResolvedValueOnce({ id: STEP_ID, renderedInput: { a: 1 }, output: { b: 2 } } as never);
      let res = await flowsRoutes.request(`/runs/${RUN_ID}/steps/${STEP_ID}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ renderedInput: { a: 1 }, output: { b: 2 } });
      expect(getFlowRunStep).toHaveBeenCalledWith(expect.anything(), RUN_ID, STEP_ID);
      vi.mocked(getFlowRunStep).mockResolvedValueOnce(null);
      res = await flowsRoutes.request(`/runs/${RUN_ID}/steps/${STEP_ID}`);
      expect(res.status).toBe(404);
    });

    it('cancel returns status; 404 and 409 mapped', async () => {
      vi.mocked(cancelFlowRun).mockResolvedValueOnce({ ok: true, status: 'cancelled' });
      let res = await post(`/runs/${RUN_ID}/cancel`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'cancelled' });
      vi.mocked(cancelFlowRun).mockResolvedValueOnce({ ok: false, error: 'already_terminal' });
      res = await post(`/runs/${RUN_ID}/cancel`);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe('already_terminal');
      vi.mocked(cancelFlowRun).mockResolvedValueOnce({ ok: false, error: 'run_not_found' });
      expect((await post(`/runs/${RUN_ID}/cancel`)).status).toBe(404);
      vi.mocked(cancelFlowRun).mockResolvedValueOnce({ ok: false, error: 'delegation_scope_restricted' });
      res = await post(`/runs/${RUN_ID}/cancel`);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'delegation_scope_restricted' });
    });
  });

  describe('W05 webhook secret route (#5220 A5)', () => {
    const SECRET = 'bwh_' + 'a'.repeat(43);
    const rotate = () => flowsRoutes.request(`/${FLOW_ID}/webhook-secret`, { method: 'POST' });

    beforeEach(() => {
      vi.mocked(createOrRotateWebhookSecret).mockReset().mockResolvedValue({
        ok: true, secret: SECRET, fingerprint: 'fp1:w5:abc', rotatedAt: '2027-03-01T10:00:00.000Z',
      });
    });

    it('webhook-secret 404s with the flag off after auth', async () => {
      vi.stubEnv('FLOWS_ENABLED', 'false');
      expect((await rotate()).status).toBe(404);
      vi.mocked(authMiddleware).mockImplementation((c: any) => c.json({ error: 'Unauthorized' }, 401));
      expect((await rotate()).status).toBe(401);
      expect(createOrRotateWebhookSecret).not.toHaveBeenCalled();
    });

    it('403 without automations.write', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, deny: ['automations:write'] } as never);
      const res = await rotate();
      expect(res.status).toBe(403);
      expect(res.headers.get('X-Test-Permission-Checked')).toBe('automations:write');
      expect(createOrRotateWebhookSecret).not.toHaveBeenCalled();
    });

    it('403 MFA_REQUIRED for a session without satisfied MFA', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'user_session' }, mfaUnsatisfied: true } as never);
      const res = await rotate();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
      expect(createOrRotateWebhookSecret).not.toHaveBeenCalled();
    });

    it('response is no-store and carries the warning', async () => {
      const res = await rotate();
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(await res.json()).toEqual({
        secret: SECRET, fingerprint: 'fp1:w5:abc', rotatedAt: '2027-03-01T10:00:00.000Z',
        warning: 'Store this secret now. It will not be shown again.',
      });
      expect(createOrRotateWebhookSecret).toHaveBeenCalledWith(expect.anything(), FLOW_ID);
    });

    it.each([
      ['flow_not_found', 404], ['not_webhook', 409], ['interactive_session_required', 403], ['partner_wide_forbidden', 403],
      ['delegation_scope_restricted', 403], ['draft_unresolvable', 409],
    ])(
      'maps %s to %i and never returns a secret',
      async (error, status) => {
        vi.mocked(createOrRotateWebhookSecret).mockResolvedValue({ ok: false, error } as never);
        const res = await rotate();
        expect(res.status).toBe(status);
        const body = await res.json();
        expect(body).toEqual({ error });
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      },
    );

    it('rejects a non-uuid id', async () => {
      expect((await flowsRoutes.request('/nope/webhook-secret', { method: 'POST' })).status).toBe(400);
      expect(createOrRotateWebhookSecret).not.toHaveBeenCalled();
    });
  });

  describe('W05 webhook deliveries route (#5220 A6)', () => {
    const list = (q = '') => flowsRoutes.request(`/${FLOW_ID}/webhook-deliveries${q}`);
    beforeEach(() => {
      vi.mocked(listWebhookDeliveries).mockReset().mockResolvedValue([]);
    });

    it('reads with automations.read in the caller context and passes limit / before', async () => {
      const res = await list('?limit=20&before=2027-03-01T00:00:00.000Z');
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Test-Permission-Checked')).toBe('automations:read');
      expect(await res.json()).toEqual({ deliveries: [], identifiersHidden: false });
      expect(listWebhookDeliveries).toHaveBeenCalledWith(expect.anything(), FLOW_ID, { limit: 20, before: '2027-03-01T00:00:00.000Z' });
    });

    it('404s with the flag off and 403s without automations.read', async () => {
      vi.stubEnv('FLOWS_ENABLED', 'false');
      expect((await list()).status).toBe(404);
      vi.stubEnv('FLOWS_ENABLED', 'true');
      setAuth({ scope: 'organization', orgId: ORG_ID, deny: ['automations:read'] } as never);
      expect((await list()).status).toBe(403);
      expect(listWebhookDeliveries).not.toHaveBeenCalled();
    });

    it('rejects a limit over 100 and a bad cursor', async () => {
      expect((await list('?limit=101')).status).toBe(400);
      expect((await list('?before=yesterday')).status).toBe(400);
      expect(listWebhookDeliveries).not.toHaveBeenCalled();
    });

    it('404s when the service reports the flow is not visible', async () => {
      vi.mocked(listWebhookDeliveries).mockResolvedValue(null);
      const res = await list();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Flow not found' });
    });
  });

  // The real listWebhookDeliveries over the fake SQL boundary above: the
  // run-body read ceiling (runBodiesRestricted) is applied to the delivery
  // log's sender-supplied identifiers (delivery id, resolver value). The RLS reach itself (which rows and flows a token
  // can see) is proven on real Postgres in flowWebhooksRls.integration.test.ts;
  // here an empty flows read stands in for "RLS hides this flow".
  describe('W05 webhook deliveries read ceiling (#5220) through the real service', () => {
    const SITE_ID = '66666666-6666-4666-8666-666666666666';
    const DEVICE_ID = '77777777-7777-4777-8777-777777777777';
    const ROW = {
      id: '88888888-8888-4888-8888-888888888888', flowId: FLOW_ID, partnerId: '99999999-9999-4999-8999-999999999999',
      receivedAt: new Date('2027-03-02T09:00:00Z'), lastAttemptAt: new Date('2027-03-02T09:00:00Z'), status: 'accepted',
      refusalCode: null, orgId: ORG_ID, runId: '44444444-4444-4444-8444-444444444444', deliveryId: 'evt_secret_42', authMode: 'hmac',
      bodyBytes: 321, attempts: 1, resolverValue: 'acme-tenant-7', signatureDigest: 'a'.repeat(64), bodySha256: 'b'.repeat(64),
    };
    const FULL = {
      id: ROW.id, receivedAt: '2027-03-02T09:00:00.000Z', status: 'accepted', refusalCode: null, orgId: ORG_ID, runId: ROW.runId,
      deliveryId: 'evt_secret_42', authMode: 'hmac', bodyBytes: 321, attempts: 1, resolverValue: 'acme-tenant-7',
    };
    const REDACTED = { ...FULL, deliveryId: null, resolverValue: null };
    const list = () => flowsRoutes.request(`/${FLOW_ID}/webhook-deliveries`);

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('../services/flows/webhook/deliveries')>('../services/flows/webhook/deliveries');
      vi.mocked(listWebhookDeliveries).mockReset().mockImplementation(actual.listWebhookDeliveries);
      dbh.results.length = 0;
      dbh.queries = 0;
    });

    it('an unrestricted org admin gets the full row', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'user_session' } } as never);
      dbh.results.push([{ id: FLOW_ID }], [ROW]);
      const res = await list();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deliveries: [FULL], identifiersHidden: false });
    });

    it('a site-restricted session gets the redacted shape (no delivery id, no resolver value)', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'user_session' }, allowedSiteIds: [SITE_ID] } as never);
      dbh.results.push([{ id: FLOW_ID }], [ROW]);
      const res = await list();
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ deliveries: [REDACTED], identifiersHidden: true });
      expect(text).not.toContain('evt_secret_42');
      expect(text).not.toContain('acme-tenant-7');
    });

    it('a device-bound principal gets the redacted shape', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, allowedDeviceIds: [DEVICE_ID] } as never);
      dbh.results.push([{ id: FLOW_ID }], [ROW]);
      const res = await list();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deliveries: [REDACTED], identifiersHidden: true });
    });

    it('a flow hidden from the caller (an empty visibility read, as RLS gives another org) gets 404 and the delivery log is never read', async () => {
      setAuth({ scope: 'organization', orgId: '12121212-1212-4121-8121-121212121212', principal: { kind: 'user_session' } } as never);
      dbh.results.push([], [ROW]);
      const res = await list();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Flow not found' });
      expect(dbh.queries).toBe(1);
    });
  });
});
