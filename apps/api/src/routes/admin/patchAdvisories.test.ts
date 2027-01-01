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
const loadFeedExport = vi.hoisted(() => vi.fn());
vi.mock('../../services/patchAdvisories/feedEntry', () => ({ loadFeedExport }));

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

    it('a call without the page parameters answers as before: the rows alone, in the same order, 500 at most', async () => {
      (db.execute as any).mockResolvedValueOnce([listRow()]);
      const res = await mountApp().request('/admin/patch-advisories');
      expect(Object.keys(await res.json())).toEqual(['data']);
      expect(db.execute).toHaveBeenCalledTimes(1);
      const q = render((db.execute as any).mock.calls[0][0]);
      expect(q.params).toContain(500);
      expect(q.sql).not.toMatch(/ILIKE|NULLS LAST/);
      // The page and the answer are in one order, and the id ends it.
      const orders = q.sql.split('ORDER BY').slice(1).map((part) => part.split('LIMIT')[0]!.replace(/\s+/g, ' ').trim());
      expect(orders).toHaveLength(2);
      expect(orders[0]).toBe("CASE a.state WHEN 'candidate' THEN 0 WHEN 'active' THEN 1 WHEN 'withdrawn' THEN 2 ELSE 3 END, a.first_flagged_at DESC, a.id");
      expect(orders[1]).toBe(orders[0]);
    });

    it('a page carries the total that the same conditions count', async () => {
      (db.execute as any).mockResolvedValueOnce([{ total: '612' }]).mockResolvedValueOnce([listRow()]);
      const res = await mountApp().request('/admin/patch-advisories?limit=50&offset=550&state=active&search=fire');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pagination).toEqual({ total: 612, limit: 50, offset: 550 });
      expect(body.data).toHaveLength(1);
      const [count, page] = (db.execute as any).mock.calls.map(([call]: [unknown]) => render(call));
      const where = (sqlText: string) => /WHERE (.*?)(?:ORDER BY|$)/s.exec(sqlText)![1]!.replace(/\$\d+/g, '$').replace(/\s+/g, ' ').trim();
      expect(where(count.sql)).toBe(where(page.sql));
      expect(count.params).toEqual(['active', '%fire%', '%fire%']);
      expect(page.params).toEqual(expect.arrayContaining(['active', '%fire%', 50, 550]));
    });

    it('a typed % or _ is looked for as it is', async () => {
      (db.execute as any).mockResolvedValueOnce([{ total: 0 }]).mockResolvedValueOnce([]);
      await mountApp().request('/admin/patch-advisories?search=' + encodeURIComponent(' 100%_ '));
      expect(render((db.execute as any).mock.calls[0][0]).params).toContain('%100\\%\\_%');
    });

    it.each([
      ['package', /^lower\(a\.package_id\) DESC/],
      ['version', /^string_to_array\(.*a\.version.*\)::numeric\[\] DESC/],
      ['severity', /^CASE a\.severity WHEN 'removes_app' THEN 1 ELSE 0 END DESC/],
      ['state', /^CASE a\.state WHEN 'candidate' THEN 0 .* END DESC/],
      ['expires', /^a\.expires_at DESC/],
    ])('sorts all of them by %s, with the usual order and the id after it', async (sort, by) => {
      (db.execute as any).mockResolvedValueOnce([{ total: 0 }]).mockResolvedValueOnce([]);
      const res = await mountApp().request(`/admin/patch-advisories?limit=50&sort=${sort}&order=desc`);
      expect(res.status).toBe(200);
      const text = render((db.execute as any).mock.calls[1][0]).sql;
      const orders = text.split('ORDER BY').slice(1).map((part) => part.split('LIMIT')[0]!.replace(/\s+/g, ' ').trim());
      expect(orders).toHaveLength(2);
      for (const order of orders) expect(order).toMatch(/^.+ DESC NULLS LAST, CASE a\.state .+ a\.first_flagged_at DESC, a\.id$/);
      expect(orders[1]).toBe(orders[0]);
      expect(orders[0]).toMatch(by);
    });

    it.each(['sort=devices', 'order=up', 'limit=0', 'limit=501', 'offset=-1', 'search=', 'page=2'])('refuses %s with 400 and no db call', async (query) => {
      const res = await mountApp().request(`/admin/patch-advisories?${query}`);
      expect(res.status).toBe(400);
      expect(db.execute).not.toHaveBeenCalled();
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

describe('publication approval and export (#14138)', () => {
  const url = `/admin/patch-advisories/${ADV_ID}/publish-approval`;

  function publishRow(overrides: Record<string, unknown> = {}) {
    return {
      id: ADV_ID,
      origin: 'instance',
      source: 'winget',
      package_id: 'Mozilla.Firefox',
      version: '128.0.1',
      severity: 'removes_app',
      state: 'active',
      expires_at: FUTURE,
      publish_state: 'none',
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mfaSatisfied = true;
    auditValues.mockResolvedValue(undefined);
  });

  it('requires MFA', async () => {
    mfaSatisfied = false;
    const res = await post(mountApp(), url, { approved: true });
    expect(res.status).toBe(403);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['missing body', undefined],
    ['empty object', {}],
    ['a string', { approved: 'true' }],
    ['extra key', { approved: true, note: 'looks bad' }],
  ])('rejects %s with 400 and no db call', async (_label, body) => {
    const res = await post(mountApp(), url, body);
    expect(res.status).toBe(400);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('404s when the advisory does not exist', async () => {
    (db.execute as any).mockResolvedValueOnce([]);
    const res = await post(mountApp(), url, { approved: true });
    expect(res.status).toBe(404);
    expect(auditValues).not.toHaveBeenCalled();
  });

  it('approves an active instance advisory, sets publish_state and writes one audit row', async () => {
    (db.execute as any)
      .mockResolvedValueOnce([publishRow()])
      .mockResolvedValueOnce([publishRow({ publish_state: 'approved' })]);
    const res = await post(mountApp(), url, { approved: true });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ id: ADV_ID, publishState: 'approved', state: 'active', origin: 'instance' });
    const lock = render((db.execute as any).mock.calls[0][0]);
    expect(lock.sql).toContain('FOR UPDATE');
    const update = render((db.execute as any).mock.calls[1][0]);
    expect(update.sql).toContain('publish_state');
    expect(update.params).toContain('approved');
    expect(update.sql).not.toContain('reviewed_by');
    expect(auditValues).toHaveBeenCalledTimes(1);
    expect(auditValues.mock.calls[0]![0]).toMatchObject({
      action: 'patch.advisory.publish_approve',
      resourceType: 'patch_advisory',
      resourceId: ADV_ID,
      orgId: null,
      partnerId: null,
    });
    expect(markRequestAuditWritten).toHaveBeenCalled();
  });

  it.each([
    ['a feed-origin row', { origin: 'feed' }, 'feed_origin'],
    ['a candidate', { state: 'candidate' }, 'not_active'],
    ['a withdrawn row', { state: 'withdrawn' }, 'not_active'],
    ['an expired row', { state: 'expired' }, 'not_active'],
    ['an active row past its expiry', { expires_at: PAST }, 'expired'],
  ])('409s approving %s and issues no UPDATE', async (_label, overrides, code) => {
    (db.execute as any).mockResolvedValueOnce([publishRow(overrides)]);
    const res = await post(mountApp(), url, { approved: true });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(code);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(auditValues).not.toHaveBeenCalled();
  });

  it('revokes an approval in any state, with an audit row', async () => {
    (db.execute as any)
      .mockResolvedValueOnce([publishRow({ state: 'withdrawn', publish_state: 'approved' })])
      .mockResolvedValueOnce([publishRow({ state: 'withdrawn', publish_state: 'none' })]);
    const res = await post(mountApp(), url, { approved: false });
    expect(res.status).toBe(200);
    expect((await res.json()).data.publishState).toBe('none');
    expect(render((db.execute as any).mock.calls[1][0]).params).toContain('none');
    expect(auditValues.mock.calls[0]![0]).toMatchObject({ action: 'patch.advisory.publish_revoke' });
  });

  it('is a no-op without an audit row when the state already matches', async () => {
    (db.execute as any).mockResolvedValueOnce([publishRow({ publish_state: 'approved' })]);
    const res = await post(mountApp(), url, { approved: true });
    expect(res.status).toBe(200);
    expect((await res.json()).data.publishState).toBe('approved');
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(auditValues).not.toHaveBeenCalled();
  });

  it('GET /export requires MFA', async () => {
    mfaSatisfied = false;
    const res = await mountApp().request('/admin/patch-advisories/export');
    expect(res.status).toBe(403);
    expect(loadFeedExport).not.toHaveBeenCalled();
  });

  it('GET /export returns the export, never cached', async () => {
    const body = { schemaVersion: 1, generatedAt: '2026-12-20T00:00:00.000Z', entries: [] };
    loadFeedExport.mockResolvedValueOnce(body);
    const res = await mountApp().request('/admin/patch-advisories/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(body);
  });
});
