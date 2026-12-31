/**
 * POST /flows/bulk (#7947 W6a): request-level gates once, then one outcome per
 * flow from the same services the row routes call. The services are mocked;
 * the per-item runner (lib/bulkOps.ts runBulkItems) is real over a mocked DB
 * context, so each item's own transaction is counted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../middleware/auth';

const gate = vi.hoisted(() => ({ mfaCalls: 0, contexts: 0, order: [] as string[] }));
const auditMock = vi.hoisted(() => vi.fn());

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  isInteractiveUserSession: (a: { principal?: { kind?: string } }) => a.principal?.kind === 'user_session',
  dbAccessContextFromAuth: (a: { scope?: string }) => ({ scope: a.scope ?? 'organization' }),
  // Stamps the checked permission so a mis-pointed gate fails the route's own assertion.
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    const prior = c.res?.headers?.get?.('X-Test-Permission-Checked');
    c.header('X-Test-Permission-Checked', prior ? `${prior},${resource}:${action}` : `${resource}:${action}`);
    const a = c.get('auth') as { denyAll?: boolean; deny?: string[] } | undefined;
    if (a?.denyAll || a?.deny?.includes(`${resource}:${action}`)) return c.json({ error: 'Forbidden' }, 403);
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    gate.mfaCalls += 1;
    const a = c.get('auth') as { mfaUnsatisfied?: boolean } | undefined;
    if (a?.mfaUnsatisfied) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    return next();
  }),
}));
vi.mock('../db', () => ({
  db: {},
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withDbAccessContext: async (_ctx: unknown, fn: () => unknown) => {
    gate.contexts += 1;
    const value = await fn();
    gate.order.push(`commit:${gate.contexts}`);
    return value;
  },
  withSystemDbAccessContext: () => { throw new Error('not expected'); },
  getCurrentDbAccessContext: () => ({ scope: 'organization' }),
}));
vi.mock('../services/flows/service', () => ({ listFlows: vi.fn(), getFlow: vi.fn(), saveDraftFlow: vi.fn() }));
vi.mock('../services/flows/versions', () => ({ enableFlow: vi.fn(), disableFlow: vi.fn() }));
vi.mock('../services/flows/archive', () => ({ archiveFlow: vi.fn(), unarchiveFlow: vi.fn() }));
vi.mock('../services/flows/deleteDraft', () => ({ deleteDraftFlow: vi.fn() }));
vi.mock('../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/auditEvents')>()),
  writeAuditEventAsync: auditMock,
}));
vi.mock('../services/flows/webhook/secret', () => ({ createOrRotateWebhookSecret: vi.fn() }));
vi.mock('../services/flows/webhook/deliveries', () => ({ listWebhookDeliveries: vi.fn() }));
vi.mock('./flowLimits', () => ({ registerFlowLimitsRoutes: vi.fn() }));
vi.mock('../services/flows/runService', () => ({
  startManualRun: vi.fn(),
  cancelFlowRun: vi.fn(),
  listFlowRuns: vi.fn(),
  getFlowRun: vi.fn(),
  getFlowRunStep: vi.fn(),
}));

import { FLOW_BULK_MAX } from '@breeze/shared';
import { authMiddleware } from '../middleware/auth';
import { archiveFlow, unarchiveFlow } from '../services/flows/archive';
import { deleteDraftFlow } from '../services/flows/deleteDraft';
import { disableFlow, enableFlow, type DisableFlowOptions } from '../services/flows/versions';
import { flowsRoutes } from './flows';

const ORG_ID = '33333333-3333-4333-8333-333333333333';
const ID = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;

type TestAuth = Partial<AuthContext> & { denyAll?: boolean; deny?: string[]; mfaUnsatisfied?: boolean };
const interactive: TestAuth = { scope: 'organization', orgId: ORG_ID, principal: { kind: 'user_session' } } as TestAuth;

function setAuth(auth: TestAuth) {
  vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
    c.set('auth', auth);
    return next();
  });
}

function bulk(body: unknown) {
  return flowsRoutes.request('/bulk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const items = (...ns: number[]) => ns.map((n) => ({ id: ID(n), expectedVersion: n }));

describe('POST /flows/bulk', () => {
  beforeEach(() => {
    vi.stubEnv('FLOWS_ENABLED', 'true');
    gate.mfaCalls = 0;
    gate.contexts = 0;
    gate.order = [];
    auditMock.mockReset().mockImplementation(async (_c: unknown, event: { resourceId: string }) => {
      // A slow insert: recorded once it has landed, so a write not awaited shows up out of order.
      await new Promise((resolve) => setTimeout(resolve, 5));
      gate.order.push(`audit:${event.resourceId}`);
    });
    setAuth(interactive);
    vi.mocked(enableFlow).mockReset().mockResolvedValue({ ok: true } as never);
    vi.mocked(disableFlow).mockReset().mockResolvedValue({ ok: true, cancelledRuns: 0 });
    vi.mocked(deleteDraftFlow).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(archiveFlow).mockReset().mockResolvedValue({ ok: true, changed: true, archivedAt: '2027-03-05T00:00:00.000Z' });
    vi.mocked(unarchiveFlow).mockReset().mockResolvedValue({ ok: true, changed: true, archivedAt: null });
  });
  afterEach(() => vi.unstubAllEnvs());

  describe('request-level checks', () => {
    it('the flows kill switch answers 404 before anything runs', async () => {
      vi.stubEnv('FLOWS_ENABLED', 'false');
      const res = await bulk({ action: 'disable', items: items(1) });
      expect(res.status).toBe(404);
      expect(disableFlow).not.toHaveBeenCalled();
    });

    it.each([
      ['enable', 'automations:write'],
      ['disable', 'automations:write'],
      ['archive', 'automations:write'],
      ['unarchive', 'automations:write'],
      ['delete_draft', 'automations:delete'],
    ] as const)('%s checks %s, the row route\'s permission, and is refused without it', async (action, permission) => {
      setAuth({ ...interactive, deny: [permission] });
      const res = await bulk({ action, items: items(1) });
      expect(res.status).toBe(403);
      expect(res.headers.get('X-Test-Permission-Checked')).toBe(`automations:read,${permission}`);
      expect(enableFlow).not.toHaveBeenCalled();
      expect(disableFlow).not.toHaveBeenCalled();
      expect(deleteDraftFlow).not.toHaveBeenCalled();
    });

    it('a delete_draft caller with automations.delete but not automations.write is admitted', async () => {
      setAuth({ ...interactive, deny: ['automations:write'] });
      const res = await bulk({ action: 'delete_draft', items: items(1) });
      expect(res.status).toBe(200);
      expect(deleteDraftFlow).toHaveBeenCalledTimes(1);
    });

    it('MFA is checked once for the request, not per item, and refuses with nothing run', async () => {
      const ok = await bulk({ action: 'disable', items: items(1, 2, 3) });
      expect(ok.status).toBe(200);
      expect(gate.mfaCalls).toBe(1);
      expect(disableFlow).toHaveBeenCalledTimes(3);

      setAuth({ ...interactive, mfaUnsatisfied: true });
      vi.mocked(disableFlow).mockClear();
      const res = await bulk({ action: 'disable', items: items(1, 2, 3) });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
      expect(disableFlow).not.toHaveBeenCalled();
    });

    it('a non-interactive session is refused once at the request for enable, with the row route\'s body', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'api_key' } } as TestAuth);
      const res = await bulk({ action: 'enable', items: items(1, 2) });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'interactive_session_required' });
      expect(enableFlow).not.toHaveBeenCalled();
    });

    it('a non-interactive session may disable and delete drafts, as the row routes allow', async () => {
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'api_key' } } as TestAuth);
      expect((await bulk({ action: 'disable', items: items(1) })).status).toBe(200);
      expect((await bulk({ action: 'delete_draft', items: items(1) })).status).toBe(200);
    });

    it('the permission is answered before the body schema', async () => {
      setAuth({ ...interactive, deny: ['automations:write'] });
      const res = await bulk({ action: 'enable', items: [] });
      expect(res.status).toBe(403);
    });

    it('the order is permission, MFA, interactive session, then the body', async () => {
      // Permission before MFA.
      setAuth({ ...interactive, deny: ['automations:write'], mfaUnsatisfied: true });
      let res = await bulk({ action: 'enable', items: items(1) });
      expect([res.status, await res.json()]).toEqual([403, { error: 'Forbidden' }]);
      // MFA before the interactive session and before the body.
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'api_key' }, mfaUnsatisfied: true } as TestAuth);
      res = await bulk({ action: 'enable', items: [] });
      expect([res.status, await res.json()]).toEqual([403, { error: 'MFA required', code: 'MFA_REQUIRED' }]);
      // The interactive session before the body.
      setAuth({ scope: 'organization', orgId: ORG_ID, principal: { kind: 'api_key' } } as TestAuth);
      res = await bulk({ action: 'enable', items: [] });
      expect([res.status, await res.json()]).toEqual([403, { error: 'interactive_session_required' }]);
      expect(enableFlow).not.toHaveBeenCalled();
    });

    it.each([
      ['no items', { action: 'disable', items: [] }],
      ['an unknown action', { action: 'pause', items: items(1) }],
      ['no action', { items: items(1) }],
      ['a non-uuid id', { action: 'disable', items: [{ id: 'nope', expectedVersion: 1 }] }],
      ['enable without expectedVersion', { action: 'enable', items: [{ id: ID(1) }] }],
      ['delete_draft without expectedVersion', { action: 'delete_draft', items: [{ id: ID(1) }] }],
      ['an unknown key', { action: 'disable', items: items(1), force: true }],
      ['not JSON', '{nope'],
    ])('400 for %s, nothing run', async (_label, body) => {
      const res = await bulk(body);
      expect(res.status).toBe(400);
      expect(enableFlow).not.toHaveBeenCalled();
      expect(disableFlow).not.toHaveBeenCalled();
      expect(deleteDraftFlow).not.toHaveBeenCalled();
    });

    it(`caps a request at FLOW_BULK_MAX (${FLOW_BULK_MAX}) flows`, async () => {
      const many = Array.from({ length: FLOW_BULK_MAX + 1 }, (_, i) => ({ id: ID(i + 1), expectedVersion: 1 }));
      expect((await bulk({ action: 'disable', items: many })).status).toBe(400);
      expect((await bulk({ action: 'disable', items: many.slice(0, FLOW_BULK_MAX) })).status).toBe(200);
    });

    it('a disable item may omit expectedVersion (a disable stops whatever is live, as the row route does)', async () => {
      const res = await bulk({ action: 'disable', items: [{ id: ID(1) }] });
      expect(res.status).toBe(200);
      expect(disableFlow).toHaveBeenCalledWith(expect.anything(), ID(1), expect.anything());
    });
  });

  describe('per item', () => {
    it('each flow runs in its own transaction, in order, with one batchId in every audit', async () => {
      const res = await bulk({ action: 'enable', items: items(1, 2, 3) });
      expect(res.status).toBe(200);
      const body = await res.json() as { batchId: string };
      expect(gate.contexts).toBe(3);
      const calls = vi.mocked(enableFlow).mock.calls;
      // The request's own auth reaches the service (its delegation ceiling and reach rule read it).
      for (const c of calls) expect(c[0]).toBe(interactive);
      expect(calls.map((c) => c[1])).toEqual([ID(1), ID(2), ID(3)]);
      expect(calls.map((c) => c[2])).toEqual([
        { expectedVersion: 1, preApprovedStepIds: [] },
        { expectedVersion: 2, preApprovedStepIds: [] },
        { expectedVersion: 3, preApprovedStepIds: [] },
      ]);
      expect(body.batchId).toMatch(/^[0-9a-f-]{36}$/);
      for (const c of calls) expect(c[3]).toEqual({ auditDetails: { batchId: body.batchId }, onAudit: expect.any(Function) });
    });

    it('delete_draft passes each listed version and the batchId; disable the batchId', async () => {
      const del = await (await bulk({ action: 'delete_draft', items: items(4) })).json() as { batchId: string };
      expect(deleteDraftFlow).toHaveBeenCalledWith(expect.anything(), ID(4), 4, { auditDetails: { batchId: del.batchId }, onAudit: expect.any(Function) });
      const dis = await (await bulk({ action: 'disable', items: items(5) })).json() as { batchId: string };
      expect(disableFlow).toHaveBeenCalledWith(expect.anything(), ID(5), { auditDetails: { batchId: dis.batchId }, onAudit: expect.any(Function) });
    });

    it('a flow listed twice for enable runs once, with the first listed version', async () => {
      const res = await bulk({ action: 'enable', items: [{ id: ID(1), expectedVersion: 3 }, { id: ID(1), expectedVersion: 9 }] });
      expect(await res.json()).toMatchObject({ total: 1, succeeded: 1 });
      expect(vi.mocked(enableFlow).mock.calls.map((c) => c[2])).toEqual([{ expectedVersion: 3, preApprovedStepIds: [] }]);
    });

    it('a flow listed twice runs once', async () => {
      const res = await bulk({ action: 'disable', items: [...items(1), { id: ID(1), expectedVersion: 9 }] });
      expect(await res.json()).toMatchObject({ total: 1, succeeded: 1 });
      expect(disableFlow).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['flow_not_found', 'skipped', 'NOT_FOUND'],
      ['version_conflict', 'skipped', 'VERSION_CONFLICT'],
      ['already_enabled', 'unchanged', 'ALREADY_ENABLED'],
      ['partner_wide_forbidden', 'skipped', 'PARTNER_WIDE_FORBIDDEN'],
      ['delegation_scope_restricted', 'skipped', 'DELEGATION_SCOPE_RESTRICTED'],
      ['slug_unavailable', 'skipped', 'SLUG_UNAVAILABLE'],
      ['flow_conversion_not_switched', 'skipped', 'CONVERSION_NOT_SWITCHED'],
      ['flow_archived', 'skipped', 'FLOW_ARCHIVED'],
      // Every 422 of the row route's ENABLE_STATUS (routes/flows.ts).
      ['invalid', 'skipped', 'VALIDATION_FAILED'],
      ['permission_missing', 'skipped', 'VALIDATION_FAILED'],
      ['pre_approval_not_eligible', 'skipped', 'VALIDATION_FAILED'],
      ['event_dispatch_not_durable', 'skipped', 'VALIDATION_FAILED'],
      ['foreach_concurrency_not_available', 'skipped', 'VALIDATION_FAILED'],
      ['webhook_secret_missing', 'skipped', 'VALIDATION_FAILED'],
      ['ai_budget_unavailable', 'skipped', 'VALIDATION_FAILED'],
    ] as const)('enable: %s → %s %s', async (error, outcome, code) => {
      vi.mocked(enableFlow).mockResolvedValueOnce({ ok: false, error } as never);
      const res = await bulk({ action: 'enable', items: items(1, 2) });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toEqual([{ id: ID(1), outcome, code }, { id: ID(2), outcome: 'succeeded' }]);
      expect(body).toMatchObject({ total: 2, succeeded: 1, [outcome]: 1, failed: 0 });
      if (outcome === 'skipped') expect(body.skippedReasons).toEqual({ [code]: 1 });
      else expect(body.skippedReasons).toEqual({});
    });

    it('enable: a refusal the request already answered (interactive_session_required) never reads as success', async () => {
      vi.mocked(enableFlow).mockResolvedValueOnce({ ok: false, error: 'interactive_session_required' });
      const body = await (await bulk({ action: 'enable', items: items(1) })).json();
      expect(body.results).toEqual([{ id: ID(1), outcome: 'failed' }]);
    });

    it.each([
      ['flow_not_found', 'skipped', 'NOT_FOUND'],
      ['not_enabled', 'unchanged', 'NOT_ENABLED'],
      ['partner_wide_forbidden', 'skipped', 'PARTNER_WIDE_FORBIDDEN'],
      ['delegation_scope_restricted', 'skipped', 'DELEGATION_SCOPE_RESTRICTED'],
    ] as const)('disable: %s → %s %s', async (error, outcome, code) => {
      vi.mocked(disableFlow).mockResolvedValueOnce({ ok: false, error });
      const body = await (await bulk({ action: 'disable', items: items(1) })).json();
      expect(body.results).toEqual([{ id: ID(1), outcome, code }]);
    });

    it.each([
      ['archive', 'flow_not_found', 'NOT_FOUND'],
      ['archive', 'partner_wide_forbidden', 'PARTNER_WIDE_FORBIDDEN'],
      ['archive', 'delegation_scope_restricted', 'DELEGATION_SCOPE_RESTRICTED'],
      ['archive', 'flow_not_disabled', 'FLOW_NOT_DISABLED'],
      ['archive', 'flow_has_no_history', 'FLOW_HAS_NO_HISTORY'],
      ['unarchive', 'flow_not_found', 'NOT_FOUND'],
      ['unarchive', 'partner_wide_forbidden', 'PARTNER_WIDE_FORBIDDEN'],
      ['unarchive', 'delegation_scope_restricted', 'DELEGATION_SCOPE_RESTRICTED'],
    ] as const)('%s: %s → skipped %s, and the next flow still runs', async (action, error, code) => {
      const service = action === 'archive' ? archiveFlow : unarchiveFlow;
      vi.mocked(service).mockResolvedValueOnce({ ok: false, error } as never);
      const body = await (await bulk({ action, items: items(1, 2) })).json();
      expect(body.results).toEqual([{ id: ID(1), outcome: 'skipped', code }, { id: ID(2), outcome: 'succeeded' }]);
      expect(service).toHaveBeenLastCalledWith(expect.anything(), ID(2), { auditDetails: { batchId: body.batchId }, onAudit: expect.any(Function) });
    });

    it.each([['archive', 'ALREADY_ARCHIVED'], ['unarchive', 'NOT_ARCHIVED']] as const)('%s of a flow that already is so is unchanged %s, with or without a listed version', async (action, code) => {
      vi.mocked(action === 'archive' ? archiveFlow : unarchiveFlow).mockResolvedValue({ ok: true, changed: false, archivedAt: null });
      const body = await (await bulk({ action, items: [{ id: ID(1) }, { id: ID(2), expectedVersion: 7 }] })).json();
      expect(body.results).toEqual([{ id: ID(1), outcome: 'unchanged', code }, { id: ID(2), outcome: 'unchanged', code }]);
    });

    it.each([
      ['flow_not_found', 'NOT_FOUND'],
      ['partner_wide_forbidden', 'PARTNER_WIDE_FORBIDDEN'],
      ['version_conflict', 'VERSION_CONFLICT'],
      ['flow_has_history', 'FLOW_HAS_HISTORY'],
    ] as const)('delete_draft: %s → skipped %s', async (error, code) => {
      vi.mocked(deleteDraftFlow).mockResolvedValueOnce({ ok: false, error });
      const body = await (await bulk({ action: 'delete_draft', items: items(1) })).json();
      expect(body.results).toEqual([{ id: ID(1), outcome: 'skipped', code }]);
      expect(body.skippedReasons).toEqual({ [code]: 1 });
    });

    it('a thrown item is failed and the next one still runs', async () => {
      vi.mocked(disableFlow).mockRejectedValueOnce(new Error('boom-secret-detail'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await bulk({ action: 'disable', items: items(1, 2) });
      const text = await res.text();
      expect(errSpy).toHaveBeenCalledWith('[runBulkItems] item failed:', expect.objectContaining({ item: ID(1) }));
      errSpy.mockRestore();
      expect(text).not.toContain('boom-secret-detail');
      const body = JSON.parse(text);
      expect(body.results).toEqual([{ id: ID(1), outcome: 'failed' }, { id: ID(2), outcome: 'succeeded' }]);
      expect(body).toMatchObject({ total: 2, succeeded: 1, failed: 1 });
    });
  });

  describe('audit as each flow commits (#14729)', () => {
    /** A service mock that hands its audit event to the route, as the real services do with `onAudit`. */
    const handsBack = (flowId: string, opts: DisableFlowOptions) => {
      opts.onAudit?.({ action: 'flow.disable', resourceType: 'flow', resourceId: flowId, orgId: ORG_ID });
    };

    it('each flow\'s audit is written after its transaction commits and before the next flow starts', async () => {
      vi.mocked(disableFlow).mockImplementation(async (_auth, flowId, opts) => {
        gate.order.push(`write:${flowId}`);
        handsBack(flowId, opts ?? {});
        return { ok: true, cancelledRuns: 0 };
      });
      const body = await (await bulk({ action: 'disable', items: items(1, 2) })).json();
      expect(body.results).toEqual([{ id: ID(1), outcome: 'succeeded' }, { id: ID(2), outcome: 'succeeded' }]);
      expect(gate.order).toEqual([`write:${ID(1)}`, 'commit:1', `audit:${ID(1)}`, `write:${ID(2)}`, 'commit:2', `audit:${ID(2)}`]);
    });

    it('a flow that throws after handing its audit back writes none; a refused flow writes none', async () => {
      vi.mocked(disableFlow).mockImplementation(async (_auth, flowId, opts) => {
        handsBack(flowId, opts ?? {});
        if (flowId === ID(1)) throw new Error('commit failed');
        if (flowId === ID(2)) return { ok: false, error: 'flow_not_found' };
        return { ok: true, cancelledRuns: 0 };
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const body = await (await bulk({ action: 'disable', items: items(1, 2, 3) })).json();
      errSpy.mockRestore();
      expect(body.results).toEqual([
        { id: ID(1), outcome: 'failed' },
        { id: ID(2), outcome: 'skipped', code: 'NOT_FOUND' },
        { id: ID(3), outcome: 'succeeded' },
      ]);
      expect(auditMock.mock.calls.map((call) => (call[1] as { resourceId: string }).resourceId)).toEqual([ID(3)]);
    });

    it('an audit write that throws is logged and the flow stays succeeded', async () => {
      vi.mocked(disableFlow).mockImplementation(async (_auth, flowId, opts) => {
        handsBack(flowId, opts ?? {});
        return { ok: true, cancelledRuns: 0 };
      });
      auditMock.mockImplementation(async (_c: unknown, event: { resourceId: string }) => {
        if (event.resourceId === ID(1)) throw new Error('audit insert failed');
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const body = await (await bulk({ action: 'disable', items: items(1, 2) })).json();
      expect(errSpy).toHaveBeenCalledWith('[runBulkItems] onItemCommitted failed:', expect.objectContaining({ batchId: body.batchId, item: ID(1) }));
      errSpy.mockRestore();
      expect(body).toMatchObject({ succeeded: 2, failed: 0 });
      expect(auditMock).toHaveBeenCalledTimes(2);
    });
  });
});
