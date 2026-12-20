import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const auditValues = vi.hoisted(() => vi.fn());

vi.mock('../../db', () => ({
  db: {
    execute: vi.fn(),
    insert: vi.fn(() => ({ values: auditValues })),
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

let mfaSatisfied = true;
vi.mock('../../middleware/auth', () => ({
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (!mfaSatisfied) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    return next();
  }),
}));

vi.mock('../../services/auditEvents', () => ({
  buildAuditLogParams: vi.fn((_c: unknown, e: Record<string, unknown>) => ({ ...e })),
}));
vi.mock('../../services/auditRequestTracking', () => ({
  markRequestAuditWritten: vi.fn(),
}));

const enqueueFeedSync = vi.hoisted(() => vi.fn(async () => true));
const readFeedStatus = vi.hoisted(() => vi.fn());
vi.mock('../../jobs/patchAdvisoryFeedSync', () => ({ enqueuePatchAdvisoryFeedSyncNow: enqueueFeedSync }));
vi.mock('../../services/patchAdvisories/feedSync', () => ({ readPatchAdvisoryFeedStatus: readFeedStatus }));

import { patchAdvisoryAdminRoutes } from './patchAdvisories';
import { db } from '../../db';
import { markRequestAuditWritten } from '../../services/auditRequestTracking';

const USER_ID = '33333333-3333-4333-8333-333333333333';
const ADV_ID = '55555555-5555-4555-8555-555555555555';

const dialect = new PgDialect();
const render = (call: unknown) => dialect.sqlToQuery(call as SQL);

function mountApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as any).set('auth', { user: { id: USER_ID, email: 'admin@example.test' } });
    await next();
  });
  app.route('/admin/patch-advisories', patchAdvisoryAdminRoutes);
  return app;
}

const FUTURE = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 60 * 1000).toISOString();

function listRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ADV_ID,
    origin: 'instance',
    source: 'winget',
    package_id: 'Mozilla.Firefox',
    version: '128.0.1',
    severity: 'removes_app',
    failure_class: null,
    state: 'candidate',
    first_flagged_at: '2026-12-01T00:00:00.000Z',
    activated_at: null,
    expires_at: FUTURE,
    withdrawn_at: null,
    withdrawal_reason: null,
    publish_state: 'none',
    reviewed_by: null,
    reviewed_by_name: null,
    partners: '3',
    devices: '12',
    attempts: '15',
    missing_partners: '2',
    failing_partners: '1',
    failing_devices: '4',
    updated_devices: '5',
    unchanged_devices: '1',
    missing_devices: '4',
    other_devices: '1',
    unverified_devices: '1',
    ...overrides,
  };
}

function transitionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ADV_ID,
    source: 'winget',
    package_id: 'Mozilla.Firefox',
    version: '128.0.1',
    severity: 'removes_app',
    state: 'candidate',
    expires_at: FUTURE,
    activated_at: null,
    withdrawn_at: null,
    withdrawal_reason: null,
    ...overrides,
  };
}

const post = (app: Hono, path: string, body?: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('patchAdvisoryAdminRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaSatisfied = true;
    auditValues.mockResolvedValue(undefined);
  });

  describe('GET /', () => {
    it('maps db rows to the admin shape with numeric counts', async () => {
      (db.execute as any).mockResolvedValueOnce([
        listRow({ state: 'active', reviewed_by: USER_ID, reviewed_by_name: 'Ada', activated_at: '2026-12-02T00:00:00.000Z' }),
        listRow({ id: '66666666-6666-4666-8666-666666666666' }),
      ]);
      const res = await mountApp().request('/admin/patch-advisories');
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data).toHaveLength(2);
      expect(data[0]).toMatchObject({
        id: ADV_ID,
        origin: 'instance',
        provider: 'winget',
        packageId: 'Mozilla.Firefox',
        version: '128.0.1',
        severity: 'removes_app',
        failureClass: null,
        state: 'active',
        firstFlaggedAt: '2026-12-01T00:00:00.000Z',
        activatedAt: '2026-12-02T00:00:00.000Z',
        withdrawnAt: null,
        publishState: 'none',
        reviewedBy: { id: USER_ID, name: 'Ada' },
        counts: {
          windowDays: 14,
          partners: 3,
          devices: 12,
          attempts: 15,
          missingPartners: 2,
          failingPartners: 1,
          failingDevices: 4,
          byOutcome: { updated: 5, unchanged: 1, missing: 4, other: 1, unverified: 1 },
        },
      });
      expect(data[1].reviewedBy).toBeNull();
      const q = render((db.execute as any).mock.calls[0][0]);
      expect(q.sql).toContain('patch_advisories');
    });

    it('filters by state when given', async () => {
      (db.execute as any).mockResolvedValueOnce([]);
      const res = await mountApp().request('/admin/patch-advisories?state=candidate');
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual([]);
      const q = render((db.execute as any).mock.calls[0][0]);
      expect(q.sql).toContain('a.state = $');
      expect(q.params).toContain('candidate');
    });

    it('rejects an unknown state with 400 and no db call', async () => {
      const res = await mountApp().request('/admin/patch-advisories?state=bogus');
      expect(res.status).toBe(400);
      expect(db.execute).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/activate', () => {
    it('requires MFA', async () => {
      mfaSatisfied = false;
      const res = await post(mountApp(), `/admin/patch-advisories/${ADV_ID}/activate`);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('MFA_REQUIRED');
      expect(db.execute).not.toHaveBeenCalled();
    });

    it('rejects a non-uuid id with 400', async () => {
      const res = await post(mountApp(), '/admin/patch-advisories/not-a-uuid/activate');
      expect(res.status).toBe(400);
      expect(db.execute).not.toHaveBeenCalled();
    });

    it('404s when the advisory does not exist', async () => {
      (db.execute as any).mockResolvedValueOnce([]);
      const res = await post(mountApp(), `/admin/patch-advisories/${ADV_ID}/activate`);
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe('not_found');
      expect(db.execute).toHaveBeenCalledTimes(1);
      expect(auditValues).not.toHaveBeenCalled();
    });

    it('409s when the advisory is not a candidate and issues no UPDATE', async () => {
      (db.execute as any).mockResolvedValueOnce([transitionRow({ state: 'active' })]);
      const res = await post(mountApp(), `/admin/patch-advisories/${ADV_ID}/activate`);
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('not_candidate');
      expect(db.execute).toHaveBeenCalledTimes(1);
      expect(auditValues).not.toHaveBeenCalled();
    });

    it('409s when the candidate has expired', async () => {
      (db.execute as any).mockResolvedValueOnce([transitionRow({ expires_at: PAST })]);
      const res = await post(mountApp(), `/admin/patch-advisories/${ADV_ID}/activate`);
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('expired');
      expect(db.execute).toHaveBeenCalledTimes(1);
    });

    it('activates a valid candidate and writes one audit row', async () => {
      (db.execute as any)
        .mockResolvedValueOnce([transitionRow()])
        .mockResolvedValueOnce([transitionRow({ state: 'active', activated_at: '2026-12-19T00:00:00.000Z' })]);
      const res = await post(mountApp(), `/admin/patch-advisories/${ADV_ID}/activate`);
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data.state).toBe('active');
      expect(data.provider).toBe('winget');
      expect(db.execute).toHaveBeenCalledTimes(2);
      expect(auditValues).toHaveBeenCalledTimes(1);
      expect(auditValues.mock.calls[0]![0]).toMatchObject({
        action: 'patch.advisory.activate',
        resourceType: 'patch_advisory',
        orgId: null,
      });
      expect(markRequestAuditWritten).toHaveBeenCalled();
    });
  });

  describe('POST /:id/withdraw', () => {
    const url = `/admin/patch-advisories/${ADV_ID}/withdraw`;

    it('requires MFA', async () => {
      mfaSatisfied = false;
      const res = await post(mountApp(), url, { reason: 'valid reason' });
      expect(res.status).toBe(403);
      expect(db.execute).not.toHaveBeenCalled();
    });

    it.each([
      ['missing body', undefined],
      ['empty object', {}],
      ['blank reason', { reason: '  ' }],
      ['too long reason', { reason: 'x'.repeat(501) }],
      ['extra key', { reason: 'ok reason', state: 'active' }],
    ])('rejects %s with 400 and no db call', async (_label, body) => {
      const res = await post(mountApp(), url, body);
      expect(res.status).toBe(400);
      expect(db.execute).not.toHaveBeenCalled();
    });

    it.each(['withdrawn', 'expired'])('409s when the advisory is %s', async (state) => {
      (db.execute as any).mockResolvedValueOnce([transitionRow({ state })]);
      const res = await post(mountApp(), url, { reason: 'valid reason' });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('not_withdrawable');
      expect(db.execute).toHaveBeenCalledTimes(1);
      expect(auditValues).not.toHaveBeenCalled();
    });

    it('withdraws an active advisory with the trimmed reason and audits it', async () => {
      (db.execute as any)
        .mockResolvedValueOnce([transitionRow({ state: 'active' })])
        .mockResolvedValueOnce([
          transitionRow({ state: 'withdrawn', withdrawn_at: '2026-12-19T00:00:00.000Z', withdrawal_reason: 'bad data' }),
        ]);
      const res = await post(mountApp(), url, { reason: '  bad data  ' });
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data.state).toBe('withdrawn');
      expect(data.withdrawalReason).toBe('bad data');

      const update = render((db.execute as any).mock.calls[1][0]);
      expect(update.sql).toContain('UPDATE patch_advisories');
      expect(update.params).toContain('bad data');
      expect(update.params).not.toContain('  bad data  ');

      expect(auditValues).toHaveBeenCalledTimes(1);
      const audit = auditValues.mock.calls[0]![0];
      expect(audit.action).toBe('patch.advisory.withdraw');
      expect(audit.details.reason).toBe('bad data');
      expect(markRequestAuditWritten).toHaveBeenCalled();
    });
  });
});

describe('patch advisory feed routes (#14137)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    mfaSatisfied = true;
  });

  it('GET /feed-status returns the status object', async () => {
    const status = { enabled: true, configured: false, url: null, publicKeyCount: 0, cursor: null };
    readFeedStatus.mockResolvedValueOnce(status);
    const res = await mountApp().request('/admin/patch-advisories/feed-status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: status });
  });

  it('POST /feed-sync requires MFA and queues nothing without it', async () => {
    mfaSatisfied = false;
    vi.stubEnv('PATCH_ADVISORY_FEED_URL', 'https://feed.example.com/patch-advisories');
    vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', 'AAAA');
    const res = await mountApp().request('/admin/patch-advisories/feed-sync', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(enqueueFeedSync).not.toHaveBeenCalled();
  });

  it('POST /feed-sync is 409 feed_not_configured with no URL or no key, and queues nothing', async () => {
    vi.stubEnv('PATCH_ADVISORY_FEED_URL', '');
    vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', '');
    let res = await mountApp().request('/admin/patch-advisories/feed-sync', { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'feed_not_configured' });

    // A release-signing key does not configure the feed.
    vi.stubEnv('PATCH_ADVISORY_FEED_URL', 'https://feed.example.com/patch-advisories');
    vi.stubEnv('RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS', 'AAAA');
    res = await mountApp().request('/admin/patch-advisories/feed-sync', { method: 'POST' });
    expect(res.status).toBe(409);
    expect(enqueueFeedSync).not.toHaveBeenCalled();
    expect(auditValues).not.toHaveBeenCalled();
  });

  it('POST /feed-sync is 409 feed_disabled when switched off', async () => {
    vi.stubEnv('PATCH_ADVISORY_FEED_ENABLED', 'false');
    vi.stubEnv('PATCH_ADVISORY_FEED_URL', 'https://feed.example.com/patch-advisories');
    vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', 'AAAA');
    const res = await mountApp().request('/admin/patch-advisories/feed-sync', { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'feed_disabled' });
    expect(enqueueFeedSync).not.toHaveBeenCalled();
  });

  it('POST /feed-sync queues one run, writes one audit row and answers 202', async () => {
    vi.stubEnv('PATCH_ADVISORY_FEED_URL', 'https://feed.example.com/patch-advisories');
    vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', 'AAAA');
    const res = await mountApp().request('/admin/patch-advisories/feed-sync', { method: 'POST' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ data: { queued: true } });
    expect(enqueueFeedSync).toHaveBeenCalledTimes(1);
    expect(auditValues).toHaveBeenCalledTimes(1);
    expect(auditValues.mock.calls[0]![0]).toMatchObject({
      action: 'patch.advisory.feed_sync',
      resourceType: 'patch_advisory',
      actorId: USER_ID,
      orgId: null,
      partnerId: null,
    });
    expect(markRequestAuditWritten).toHaveBeenCalled();
  });

  it('POST /feed-sync is 503 and writes no audit row when the queue is unavailable', async () => {
    vi.stubEnv('PATCH_ADVISORY_FEED_URL', 'https://feed.example.com/patch-advisories');
    vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', 'AAAA');
    enqueueFeedSync.mockRejectedValueOnce(new Error('redis down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await mountApp().request('/admin/patch-advisories/feed-sync', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(auditValues).not.toHaveBeenCalled();
  });
});
