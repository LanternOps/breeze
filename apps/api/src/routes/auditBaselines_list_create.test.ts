import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// ── Mocks ──────────────────────────────────────────────────────────

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },

  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  auditBaselines: {
    id: 'auditBaselines.id',
    orgId: 'auditBaselines.orgId',
    name: 'auditBaselines.name',
    osType: 'auditBaselines.osType',
    profile: 'auditBaselines.profile',
    settings: 'auditBaselines.settings',
    isActive: 'auditBaselines.isActive',
    createdBy: 'auditBaselines.createdBy',
    createdAt: 'auditBaselines.createdAt',
    updatedAt: 'auditBaselines.updatedAt',
  },
  auditBaselineApplyApprovals: {
    id: 'auditBaselineApplyApprovals.id',
    orgId: 'auditBaselineApplyApprovals.orgId',
    baselineId: 'auditBaselineApplyApprovals.baselineId',
    requestedBy: 'auditBaselineApplyApprovals.requestedBy',
    status: 'auditBaselineApplyApprovals.status',
    requestPayload: 'auditBaselineApplyApprovals.requestPayload',
    expiresAt: 'auditBaselineApplyApprovals.expiresAt',
    approvedBy: 'auditBaselineApplyApprovals.approvedBy',
    approvedAt: 'auditBaselineApplyApprovals.approvedAt',
    consumedAt: 'auditBaselineApplyApprovals.consumedAt',
    createdAt: 'auditBaselineApplyApprovals.createdAt',
    updatedAt: 'auditBaselineApplyApprovals.updatedAt',
  },
  auditBaselineResults: {
    orgId: 'auditBaselineResults.orgId',
    deviceId: 'auditBaselineResults.deviceId',
    baselineId: 'auditBaselineResults.baselineId',
    compliant: 'auditBaselineResults.compliant',
    score: 'auditBaselineResults.score',
    deviations: 'auditBaselineResults.deviations',
    checkedAt: 'auditBaselineResults.checkedAt',
    remediatedAt: 'auditBaselineResults.remediatedAt',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    hostname: 'devices.hostname',
    osType: 'devices.osType',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/commandQueue', () => ({
  CommandTypes: { APPLY_AUDIT_POLICY_BASELINE: 'apply_audit_policy_baseline' },
  queueCommandForExecution: vi.fn(),
}));

vi.mock('../services/auditBaselineService', () => ({
  getTemplateSettings: vi.fn().mockReturnValue({ 'auditpol:AccountLogon': 'Success and Failure' }),
}));

vi.mock('../jobs/auditBaselineJobs', () => ({
  enqueueAuditDriftEvaluation: vi.fn(),
}));

vi.mock('./networkShared', () => ({
  resolveOrgId: vi.fn(),
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { auditBaselineRoutes } from './auditBaselines';
import { resolveOrgId } from './networkShared';
import { enqueueAuditDriftEvaluation } from '../jobs/auditBaselineJobs';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';

// ── Constants ──────────────────────────────────────────────────────

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID_2 = '22222222-2222-2222-2222-222222222222';
const BASELINE_ID = '33333333-3333-3333-3333-333333333333';
const DEVICE_ID = '44444444-4444-4444-4444-444444444444';
const APPROVAL_ID = '55555555-5555-5555-5555-555555555555';

const NOW = new Date('2026-03-13T12:00:00Z');

function setAuth(overrides: Record<string, unknown> = {}) {
  vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'test@test.com', name: 'Test' },
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (id: string) => id === ORG_ID,
      orgCondition: () => undefined,
      ...overrides,
    });
    return next();
  });
}

function makeApp() {
  const app = new Hono();
  app.route('/baselines', auditBaselineRoutes);
  return app;
}

// ── Tests ──────────────────────────────────────────────────────────


describe('auditBaselines routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    setAuth();
    app = makeApp();
  });

  // ────────────────────── GET / ──────────────────────
  describe('GET / (list baselines)', () => {
    it('returns 200 with baselines for org-scoped user', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      const rows = [
        {
          id: BASELINE_ID,
          orgId: ORG_ID,
          name: 'CIS L1 Windows',
          osType: 'windows',
          profile: 'cis_l1',
          settings: {},
          isActive: true,
          createdBy: 'user-1',
          createdAt: NOW,
          updatedAt: NOW,
        },
      ];
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue(rows),
          }),
        }),
      } as any);

      const res = await app.request('/baselines');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe(BASELINE_ID);
      expect(body.data[0].createdAt).toBe(NOW.toISOString());
      expect(body.canManage).toBe(true);
    });

    it('returns error when resolveOrgId fails', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ error: 'Access denied', status: 403 } as any);

      const res = await app.request('/baselines');
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe('Access denied');
    });

    it('filters by osType and profile query params', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request('/baselines?osType=windows&profile=cis_l1');
      expect(res.status).toBe(200);
    });

    it('filters by isActive query param', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request('/baselines?isActive=true');
      expect(res.status).toBe(200);
    });
  });

  // ────────────────────── POST / (create) ──────────────────────
  describe('POST / (create baseline)', () => {
    it('creates a baseline with auto-generated template settings', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      const created = {
        id: BASELINE_ID,
        orgId: ORG_ID,
        name: 'New Baseline',
        osType: 'windows',
        profile: 'cis_l1',
        settings: { 'auditpol:AccountLogon': 'Success and Failure' },
        isActive: true,
        createdBy: 'user-1',
        createdAt: NOW,
        updatedAt: NOW,
      };
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => {
        return { created, switchedOff: [] };
      });

      const res = await app.request('/baselines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'New Baseline',
          osType: 'windows',
          profile: 'cis_l1',
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe(BASELINE_ID);
    });

    it('returns 400 when orgId is required but missing', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: null } as any);

      const res = await app.request('/baselines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Test',
          osType: 'windows',
          profile: 'cis_l1',
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('orgId is required');
    });

    it('returns 400 for custom profile without settings', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);

      const res = await app.request('/baselines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Custom Baseline',
          osType: 'windows',
          profile: 'custom',
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('settings are required');
    });

    it('updates an existing baseline when id is provided', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      const existing = {
        id: BASELINE_ID,
        orgId: ORG_ID,
        name: 'Old Name',
        osType: 'windows',
        profile: 'cis_l1',
        settings: {},
        isActive: true,
        createdBy: 'user-1',
        createdAt: NOW,
        updatedAt: NOW,
      };
      const updated = { ...existing, name: 'Updated Name', updatedAt: NOW };
      vi.mocked(db.transaction).mockResolvedValue({ switchedOff: [] });
      // The row as stored after the transaction
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([updated]),
          }),
        }),
      } as any);

      const res = await app.request('/baselines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: BASELINE_ID,
          name: 'Updated Name',
          osType: 'windows',
          profile: 'cis_l1',
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.name).toBe('Updated Name');
    });

    it('returns 404 when updating a non-existent baseline', async () => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({
        execute: async () => [],
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
      }));

      const res = await app.request('/baselines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: BASELINE_ID,
          name: 'Updated Name',
          osType: 'windows',
          profile: 'cis_l1',
        }),
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Baseline not found');
    });

    // The list's Active switch sends the id and the new value only, so a field
    // the request leaves out must not be written back from anywhere.
    describe('update with fields left out', () => {
      const stored = {
        id: BASELINE_ID,
        orgId: ORG_ID,
        name: 'Stored name',
        osType: 'windows',
        profile: 'cis_l1',
        settings: { 'auditpol:Logon': 'Failure' },
        isActive: false,
        createdBy: 'user-1',
        createdAt: NOW,
        updatedAt: NOW,
      };
      const TEMPLATE = { 'auditpol:AccountLogon': 'Success and Failure' };

      /** Runs the real transaction callback and returns every `.set()` it made. */
      async function update(body: Record<string, unknown>, row: Record<string, unknown> = stored) {
        vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
        vi.mocked(db.select).mockReset();
        const select = () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) });
        vi.mocked(db.select).mockImplementation(select as any);
        const steps: string[] = [];
        const sets: Record<string, unknown>[] = [];
        vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({
          execute: async () => { steps.push('lock'); return []; },
          select: () => { steps.push('read'); return select(); },
          update: () => ({
            set: (values: Record<string, unknown>) => {
              sets.push(values);
              steps.push('write');
              return { where: () => Object.assign(Promise.resolve(), { returning: async () => [] }) };
            },
          }),
        }));
        const res = await app.request('/baselines', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: BASELINE_ID, ...body }),
        });
        return { res, sets, steps, own: sets.at(-1) };
      }

      it.each([
        ['off', false, 1],
        ['on', true, 2], // the other active baseline of the system goes off first
      ])('switching %s writes the active state only', async (_label, isActive, writes) => {
        const { res, sets, own } = await update({ isActive });
        expect(res.status).toBe(200);
        expect(sets).toHaveLength(writes);
        expect(own).toEqual({ isActive, updatedAt: expect.any(Date) });
      });

      it('takes the lock, then reads, then writes', async () => {
        const { steps } = await update({ isActive: true });
        expect(steps).toEqual(['lock', 'read', 'write', 'write']);
      });

      it('accepts a custom baseline without settings', async () => {
        const { res, own } = await update({ isActive: true }, { ...stored, profile: 'custom' });
        expect(res.status).toBe(200);
        expect(own).not.toHaveProperty('settings');
      });

      it('keeps the stored settings when system and profile are sent unchanged', async () => {
        const { res, own } = await update({ name: 'Renamed', osType: 'windows', profile: 'cis_l1' });
        expect(res.status).toBe(200);
        expect(own).toMatchObject({ name: 'Renamed' });
        expect(own).not.toHaveProperty('settings');
        expect(own).not.toHaveProperty('isActive');
      });

      it('leaves the other baselines alone when the active state and the system stay the same', async () => {
        const { sets } = await update({ name: 'Renamed' }, { ...stored, isActive: true });
        expect(sets).toEqual([{ name: 'Renamed', updatedAt: expect.any(Date) }]);
      });

      it('turns off the active baseline of the system an active baseline moves to', async () => {
        const { sets, own } = await update({ osType: 'linux' }, { ...stored, isActive: true });
        expect(sets).toHaveLength(2);
        expect(sets[0]).toEqual({ isActive: false, updatedAt: expect.any(Date) });
        expect(own).toMatchObject({ osType: 'linux' });
      });

      it.each([
        ['another profile', { profile: 'cis_l2' }],
        ['another system', { osType: 'linux' }],
        ['settings sent empty', { settings: {} }],
      ])('fills in the template for %s', async (_label, body) => {
        const { res, own } = await update(body);
        expect(res.status).toBe(200);
        expect(own).toMatchObject({ settings: TEMPLATE });
      });

      it('refuses a change to a custom profile without settings', async () => {
        const { res, sets } = await update({ profile: 'custom' });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toContain('settings are required');
        expect(sets).toEqual([]);
      });

      it('writes the settings a request sends', async () => {
        const settings = { 'auditpol:Logon': 'Success' };
        const { own } = await update({ name: 'N', osType: 'windows', profile: 'custom', settings, isActive: true });
        expect(own).toEqual({
          name: 'N', osType: 'windows', profile: 'custom', settings, isActive: true, updatedAt: expect.any(Date),
        });
      });
    });

    it.each([
      ['create', { name: 'N', osType: 'windows', profile: 'cis_l1' }],
      ['update', { id: BASELINE_ID, isActive: true }],
    ])('answers 403 to a site-restricted caller before any read, write or job (%s)', async (_label, body) => {
      setAuth({ allowedSiteIds: ['66666666-6666-6666-6666-666666666666'] });
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      const res = await app.request('/baselines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      expect(db.select).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(enqueueAuditDriftEvaluation).not.toHaveBeenCalled();
    });

    it.each(['name', 'osType', 'profile'])('still requires %s to create', async (field) => {
      vi.mocked(resolveOrgId).mockReturnValue({ orgId: ORG_ID } as any);
      const body: Record<string, unknown> = { name: 'Test', osType: 'windows', profile: 'cis_l1' };
      delete body[field];
      const res = await app.request('/baselines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('returns 400 for invalid osType', async () => {
      const res = await app.request('/baselines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Test',
          osType: 'freebsd',
          profile: 'cis_l1',
        }),
      });

      expect(res.status).toBe(400);
    });
  });

});
