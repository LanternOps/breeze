import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import type { WorkspaceDatabase } from '../hostTypes';
import { createContentRoutes, type ContentRouteDeps } from './content';
import type { WorkspaceRouteEnv } from './adminGate';
import { TransientIngestError } from '../services/ingestErrors';

const { busyPatterns } = vi.hoisted(() => ({
  /** Patterns whose check is refused as though the turn's probe budget were spent. */
  busyPatterns: new Set<string>(),
}));
// The probe budget is shared by everything in one event-loop turn, so a route
// test cannot spend it on demand. Every other pattern gets the real check.
vi.mock('@breeze/shared/validators', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared/validators')>();
  return {
    ...actual,
    validateDlpPattern: (pattern: string) => busyPatterns.has(pattern)
      ? { ok: false, reason: 'pattern_check_budget_exceeded' }
      : actual.validateDlpPattern(pattern),
  };
});

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_B = '99999999-9999-4999-8999-999999999999';

/** Extract bound literals from a drizzle condition (mirrors credentialService.test.ts). */
function boundValues(value: unknown): unknown[] {
  if (!value || typeof value !== 'object') return [];
  const candidate = value as { value?: unknown; queryChunks?: unknown[] };
  const own = Object.prototype.hasOwnProperty.call(candidate, 'value') ? [candidate.value] : [];
  return [...own, ...(candidate.queryChunks ?? []).flatMap(boundValues)];
}

/**
 * In-memory drizzle-stub backing getOrgSettings/putOrgSettings, filtered by the
 * orgId bound into the WHERE clause so two orgs can coexist in one process:
 * select(...).from(...).where(eq(orgId)) resolves only that org's row(s);
 * insert(...).values(...).onConflictDoUpdate(...) upserts by orgId so a
 * PUT-then-GET in the same test observes the write.
 */
function fakeSettingsDb(initialRows: Record<string, unknown>[] = []) {
  const rows = [...initialRows];
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(async (condition: unknown) => {
          const vals = boundValues(condition);
          return rows.filter((r) => vals.includes(r.orgId));
        }),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((row: Record<string, unknown>) => ({
        onConflictDoUpdate: vi.fn(async ({ set }: { set: Record<string, unknown> }) => {
          const idx = rows.findIndex((r) => r.orgId === row.orgId);
          if (idx === -1) rows.push(row);
          else rows[idx] = { ...rows[idx], ...set };
        }),
      })),
    })),
  };
  return db as unknown as WorkspaceDatabase;
}

/** A settings db with content already enabled for the given orgs. */
function enabledDb(...orgIds: string[]) {
  return fakeSettingsDb(orgIds.map((orgId) => ({ orgId, contentEnabled: true, dlpConfig: {} })));
}

function makeApp(overrides: Partial<ContentRouteDeps> = {}, auth?: object | null) {
  const ingest = {
    run: vi.fn(async () => ({ processed: 2, remaining: 5, errors: [] })),
    status: vi.fn(async () => ({
      eligible: 10, extracted: 3, failed: 1, skippedTooLarge: 0, skippedBinary: 1, pending: 5,
    })),
  };
  const ingestJobs = {
    ensureJob: vi.fn(async () => ({ job: { id: 'job-1', orgId: ORG_ID }, created: true })),
    list: vi.fn(async () => [{ id: 'job-1', orgId: ORG_ID }]),
  };
  const ingestRunner = {
    advance: vi.fn(async () => ({ advanced: true, job: { id: 'job-1', orgId: ORG_ID } })),
  };
  const deps: ContentRouteDeps = {
    contentIngestService: ingest as unknown as ContentRouteDeps['contentIngestService'],
    ingestJobs: ingestJobs as unknown as ContentRouteDeps['ingestJobs'],
    ingestRunner: ingestRunner as unknown as ContentRouteDeps['ingestRunner'],
    // Default to content-enabled for ORG_ID so the behavior suites exercise the
    // live routes; gating/settings suites pass an explicit db.
    db: enabledDb(ORG_ID),
    audit: vi.fn(async () => {}),
    log: vi.fn(),
    ...overrides,
  };
  const app = new Hono<WorkspaceRouteEnv>();
  app.use('*', async (c, next) => {
    if (auth !== null) {
      c.set('auth', (auth ?? {
        user: { id: 'admin-1' }, scope: 'partner', accessibleOrgIds: [ORG_ID],
      }) as WorkspaceRouteEnv['Variables']['auth']);
      c.set('extensionAuthorization', {
        hasPermission: () => true,
        mfaSatisfied: true,
      });
    }
    await next();
  });
  app.route('/', createContentRoutes(deps));
  return { app, ingest, ingestJobs, ingestRunner, deps };
}

describe('content routes — per-org content flag gating', () => {
  it('404s content routes when content is disabled for the org (auth resolved first)', async () => {
    const { app, ingest } = makeApp({ db: fakeSettingsDb() }); // no row → disabled
    for (const [method, path] of [
      ['POST', `/content/ingest-run?orgId=${ORG_ID}`],
      ['GET', `/content/status?orgId=${ORG_ID}`],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(ingest.run).not.toHaveBeenCalled();
  });

  // Deliberate observable change (W2 Task 3): the flag gate now runs AFTER
  // adminGate, so an unauthenticated probe hits auth before the feature 404.
  it('rejects an unauthenticated probe at the admin gate, before the feature check', async () => {
    const { app, ingest } = makeApp({ db: fakeSettingsDb() }, null); // no auth context at all
    const res = await app.request(`/content/status?orgId=${ORG_ID}`);
    expect(res.status).toBe(403);
    expect(ingest.status).not.toHaveBeenCalled();
  });

  it('serves routes when content is enabled for the org', async () => {
    const { app } = makeApp({ db: enabledDb(ORG_ID) });
    const res = await app.request(`/content/status?orgId=${ORG_ID}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ pending: 5, extracted: 3 });
  });

  // The per-org property the env var could never express: enabled for A,
  // disabled for B, one process, one db.
  it('gates per org in the same process: A enabled → 200, B disabled → 404', async () => {
    const { app, ingest } = makeApp({ db: enabledDb(ORG_ID) }, {
      user: { id: 'admin-1' }, scope: 'system', accessibleOrgIds: null,
    });
    const a = await app.request(`/content/status?orgId=${ORG_ID}`);
    expect(a.status).toBe(200);
    const b = await app.request(`/content/status?orgId=${ORG_B}`);
    expect(b.status).toBe(404);
    expect(ingest.status).toHaveBeenCalledTimes(1);
    expect(ingest.status).toHaveBeenCalledWith(ORG_ID);
  });
});

describe('content routes — behavior (content enabled)', () => {
  it('requires admin scope', async () => {
    const { app } = makeApp({}, {
      user: { id: 'u1' }, scope: 'organization', orgId: ORG_ID, accessibleOrgIds: [ORG_ID],
    });
    const res = await app.request(`/content/ingest-run?orgId=${ORG_ID}`, { method: 'POST' });
    expect(res.status).toBe(403);
  });

  it('requires orgId', async () => {
    const { app } = makeApp();
    const res = await app.request('/content/status');
    expect(res.status).toBe(400);
  });

  it('runs an ingest batch and audits the run', async () => {
    const { app, ingest, deps } = makeApp();
    const res = await app.request(`/content/ingest-run?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch: 25 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 2, remaining: 5, errors: [] });
    expect(ingest.run).toHaveBeenCalledWith(ORG_ID, 25);
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'workspace.content.ingest_run',
      orgId: ORG_ID,
      result: 'success',
    }));
  });

  it('defaults the batch size and rejects out-of-range/unknown fields', async () => {
    const { app, ingest } = makeApp();
    const ok = await app.request(`/content/ingest-run?orgId=${ORG_ID}`, { method: 'POST' });
    expect(ok.status).toBe(200);
    expect(ingest.run).toHaveBeenCalledWith(ORG_ID, 10);

    const bad = await app.request(`/content/ingest-run?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch: 1000 }),
    });
    expect(bad.status).toBe(400);

    const unknown = await app.request(`/content/ingest-run?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch: 5, nope: true }),
    });
    expect(unknown.status).toBe(400);
  });

  it('enrich-run answers 503 when no enrichment service is configured', async () => {
    const { app } = makeApp();
    const res = await app.request(`/content/enrich-run?orgId=${ORG_ID}`, { method: 'POST' });
    expect(res.status).toBe(503);
  });

  it('enrich-run drives the enrichment service and audits', async () => {
    const enrichment = { run: vi.fn(async () => ({ processed: 3, remaining: 1, errors: [] })) };
    const { app, deps } = makeApp({
      enrichmentService: enrichment as unknown as ContentRouteDeps['enrichmentService'],
    });
    const res = await app.request(`/content/enrich-run?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch: 3 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 3, remaining: 1, errors: [] });
    expect(enrichment.run).toHaveBeenCalledWith(ORG_ID, 3);
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'workspace.content.enrich_run',
    }));
  });

  it('enrich-run answers 503 when the provider is rate-limited/down (TransientIngestError)', async () => {
    const enrichment = { run: vi.fn(async () => { throw new TransientIngestError('anthropic_429'); }) };
    const { app, deps } = makeApp({
      enrichmentService: enrichment as unknown as ContentRouteDeps['enrichmentService'],
    });
    const res = await app.request(`/content/enrich-run?orgId=${ORG_ID}`, { method: 'POST' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'enrichment provider unavailable or rate limited; retry later',
    });
    // A transient cap is not a successful run — nothing is audited as success.
    expect(deps.audit).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'workspace.content.enrich_run',
    }));
  });

  it('enrich-run answers 503 (not 200) when the run degraded because AI is unavailable', async () => {
    // The degraded run returns a NORMAL-looking body — processed 0, remaining
    // 0, no errors — so without the aiUnavailable flag an admin who explicitly
    // asked to enrich would be told "0 files, all done" about an org whose AI
    // provider is missing or switched off.
    const enrichment = {
      run: vi.fn(async () => ({
        processed: 0, remaining: 0, errors: [], aiUnavailable: true as const,
      })),
    };
    const { app, deps } = makeApp({
      enrichmentService: enrichment as unknown as ContentRouteDeps['enrichmentService'],
    });

    const res = await app.request(`/content/enrich-run?orgId=${ORG_ID}`, { method: 'POST' });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'enrichment unavailable (no model credentials configured)',
    });
    // Audited as a FAILURE, like ingest-run's failure path — an admin action
    // that produced nothing must still leave a trail.
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'workspace.content.enrich_run',
      result: 'failure',
    }));
    // ...and never as a success.
    expect(deps.audit).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'workspace.content.enrich_run',
      result: 'success',
    }));
  });

  it('enrich-run rethrows a non-transient error (surfaces as 500)', async () => {
    const enrichment = { run: vi.fn(async () => { throw new Error('kaboom'); }) };
    const { app } = makeApp({
      enrichmentService: enrichment as unknown as ContentRouteDeps['enrichmentService'],
    });
    const res = await app.request(`/content/enrich-run?orgId=${ORG_ID}`, { method: 'POST' });
    expect(res.status).toBe(500);
  });

  it('reports per-file errors in the response body', async () => {
    const { app } = makeApp({
      contentIngestService: {
        run: vi.fn(async () => ({
          processed: 1, remaining: 0,
          errors: [{ fileIndexId: 'f1', relPath: 'a/b.md', error: 'smb read failed' }],
        })),
        status: vi.fn(),
      } as unknown as ContentRouteDeps['contentIngestService'],
    });
    const res = await app.request(`/content/ingest-run?orgId=${ORG_ID}`, { method: 'POST' });
    const body = await res.json();
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].relPath).toBe('a/b.md');
  });
});

describe('content routes — settings (exempt from the content flag gate)', () => {
  it('GET returns defaults for an un-provisioned org even while content is disabled', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contentEnabled).toBe(false);
    expect(body.dlpConfig.detectors.ssn).toBe('redact');
    expect(body.dlpConfig.customPatterns).toEqual([]);
  });

  it('PUT flips contentEnabled and round-trips through GET', async () => {
    const db = fakeSettingsDb();
    const { app } = makeApp({ db });

    const putRes = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentEnabled: true }),
    });
    expect(putRes.status).toBe(200);
    expect((await putRes.json()).contentEnabled).toBe(true);

    const getRes = await app.request(`/content/settings?orgId=${ORG_ID}`);
    expect((await getRes.json()).contentEnabled).toBe(true);
  });

  it('normalizes an invalid detector action to the safe default', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dlpConfig: { detectors: { ssn: 'nonsense' } } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dlpConfig.detectors.ssn).toBe('redact');
  });

  it('rejects a custom DLP pattern with a catastrophic nested-quantifier shape', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dlpConfig: { customPatterns: [{ name: 'evil', pattern: '(a+)+$', action: 'redact' }] },
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.details[0]).toMatchObject({ name: 'evil', reason: 'nested_quantifier' });
  });

  it('rejects a custom DLP pattern that exceeds the shared length cap', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dlpConfig: { customPatterns: [{ name: 'too-long', pattern: 'a'.repeat(201), action: 'redact' }] },
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.details[0]).toMatchObject({ name: 'too-long', reason: 'pattern_too_long' });
  });

  it('refuses 50 slow custom DLP patterns within a bounded time', async () => {
    await new Promise((resolve) => setImmediate(resolve));
    const { app } = makeApp({ db: fakeSettingsDb() });
    const slow = Array.from({ length: 50 }, (_, i) => ({ name: `slow${i}`, pattern: `(?<g${i}>a|[a])+$`, action: 'redact' }));
    const started = Date.now();
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dlpConfig: { customPatterns: slow } }),
    });
    expect(res.status).toBe(400);
    expect(Date.now() - started).toBeLessThan(1_500);
    // End the turn, as the end of a request does, so the next test starts fresh.
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('answers 503 with Retry-After when pattern checks are refused only for a spent probe budget; nothing is written', async () => {
    busyPatterns.add('EMP-\\d{6}');
    try {
      const db = fakeSettingsDb();
      const { app, deps } = makeApp({ db });
      const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          dlpConfig: { customPatterns: [{ name: 'employee-id', pattern: 'EMP-\\d{6}', action: 'redact' }] },
        }),
      });
      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('1');
      expect(await res.json()).toMatchObject({ code: 'pattern_check_busy' });
      expect(db.insert).not.toHaveBeenCalled();
      expect(deps.audit).not.toHaveBeenCalled();
    } finally {
      busyPatterns.clear();
    }
  });

  it('still answers 400 when a spent-budget refusal comes with a pattern refused outright', async () => {
    busyPatterns.add('EMP-\\d{6}');
    try {
      const { app } = makeApp({ db: fakeSettingsDb() });
      const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          dlpConfig: {
            customPatterns: [
              { name: 'employee-id', pattern: 'EMP-\\d{6}', action: 'redact' },
              { name: 'evil', pattern: '(a+)+$', action: 'redact' },
            ],
          },
        }),
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('Retry-After')).toBeNull();
    } finally {
      busyPatterns.clear();
    }
  });

  it('rejects more than the shared max custom DLP pattern count', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const many = Array.from({ length: 51 }, (_, i) => ({ name: `p${i}`, pattern: `p${i}`, action: 'redact' }));
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dlpConfig: { customPatterns: many } }),
    });
    expect(res.status).toBe(400);
  });

  it('accepts and persists a safe custom DLP pattern', async () => {
    const db = fakeSettingsDb();
    const { app } = makeApp({ db });
    const putRes = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dlpConfig: { customPatterns: [{ name: 'employee-id', pattern: 'EMP-\\d{6}', action: 'redact' }] },
      }),
    });
    expect(putRes.status).toBe(200);
    const body = await putRes.json();
    expect(body.dlpConfig.customPatterns).toEqual([{ name: 'employee-id', pattern: 'EMP-\\d{6}', action: 'redact' }]);
  });

  it('rejects unknown top-level keys', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentEnabled: true, nope: true }),
    });
    expect(res.status).toBe(400);
  });

  it('requires admin scope, same as the other content routes', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() }, {
      user: { id: 'u1' }, scope: 'organization', orgId: ORG_ID, accessibleOrgIds: [ORG_ID],
    });
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`);
    expect(res.status).toBe(403);
  });

  it('rejects enabling content with only workspace:write (no workspace:execute/devices:execute)', async () => {
    // Simulate a caller that only has the configuration-authority grant, same
    // shape as adminGate's write-only fallback for the rest of /content/*.
    const writeOnlyApp = new Hono<WorkspaceRouteEnv>();
    writeOnlyApp.use('*', async (c, next) => {
      c.set('auth', { user: { id: 'u1' }, scope: 'partner', accessibleOrgIds: [ORG_ID] } as WorkspaceRouteEnv['Variables']['auth']);
      c.set('extensionAuthorization', {
        hasPermission: (resource: string, action: string) => resource === 'workspace' && action === 'write',
        mfaSatisfied: true,
      });
      await next();
    });
    writeOnlyApp.route('/', createContentRoutes({
      contentIngestService: { run: vi.fn(), status: vi.fn() } as unknown as ContentRouteDeps['contentIngestService'],
      ingestJobs: { ensureJob: vi.fn(), list: vi.fn() } as unknown as ContentRouteDeps['ingestJobs'],
      ingestRunner: { advance: vi.fn() } as unknown as ContentRouteDeps['ingestRunner'],
      db: fakeSettingsDb(),
      audit: vi.fn(async () => {}),
      log: vi.fn(),
    }));

    const res = await writeOnlyApp.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentEnabled: true }),
    });
    expect(res.status).toBe(403);
  });

  it('rejects relaxing a DLP detector with only workspace:write', async () => {
    const writeOnlyApp = new Hono<WorkspaceRouteEnv>();
    writeOnlyApp.use('*', async (c, next) => {
      c.set('auth', { user: { id: 'u1' }, scope: 'partner', accessibleOrgIds: [ORG_ID] } as WorkspaceRouteEnv['Variables']['auth']);
      c.set('extensionAuthorization', {
        hasPermission: (resource: string, action: string) => resource === 'workspace' && action === 'write',
        mfaSatisfied: true,
      });
      await next();
    });
    writeOnlyApp.route('/', createContentRoutes({
      contentIngestService: { run: vi.fn(), status: vi.fn() } as unknown as ContentRouteDeps['contentIngestService'],
      ingestJobs: { ensureJob: vi.fn(), list: vi.fn() } as unknown as ContentRouteDeps['ingestJobs'],
      ingestRunner: { advance: vi.fn() } as unknown as ContentRouteDeps['ingestRunner'],
      db: fakeSettingsDb(),
      audit: vi.fn(async () => {}),
      log: vi.fn(),
    }));

    const res = await writeOnlyApp.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dlpConfig: { detectors: { ssn: 'off' } } }),
    });
    expect(res.status).toBe(403);
  });

  it('allows a workspace:execute + devices:execute caller to enable content', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const res = await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentEnabled: true }),
    });
    expect(res.status).toBe(200);
  });

  it('audits the settings update', async () => {
    const { app, deps } = makeApp({ db: fakeSettingsDb() });
    await app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentEnabled: true }),
    });
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'workspace.content.settings_update',
      orgId: ORG_ID,
      result: 'success',
    }));
  });
});

describe('content routes — #3474 cleanup', () => {
  const put = (app: ReturnType<typeof makeApp>['app'], body: unknown) =>
    app.request(`/content/settings?orgId=${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('flag-gate 404 body matches every other 404 ("not found")', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() }); // content disabled (no row)
    const res = await app.request(`/content/status?orgId=${ORG_ID}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
  });

  it('audit details carry dlpConfig before/after when dlpConfig is changed', async () => {
    const { app, deps } = makeApp({ db: fakeSettingsDb() });
    const res = await put(app, { dlpConfig: { detectors: { email: 'block' } } });
    expect(res.status).toBe(200);
    const call = vi.mocked(deps.audit).mock.calls.at(-1)![0] as { details: Record<string, any> };
    expect(call.details.dlpConfigBefore.detectors.email).toBe('off');
    expect(call.details.dlpConfigAfter.detectors.email).toBe('block');
  });

  it('audit details omit dlpConfig when only contentEnabled is patched', async () => {
    const { app, deps } = makeApp({ db: fakeSettingsDb() });
    await put(app, { contentEnabled: true });
    const call = vi.mocked(deps.audit).mock.calls.at(-1)![0] as { details: Record<string, unknown> };
    expect(call.details).not.toHaveProperty('dlpConfigBefore');
    expect(call.details).not.toHaveProperty('dlpConfigAfter');
  });

  it("rejects a typo'd detector key instead of silently dropping it", async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const res = await put(app, { dlpConfig: { detectors: { credit_crad: 'block' } } });
    expect(res.status).toBe(400);
    expect(JSON.stringify((await res.json()).details)).toContain('credit_crad');
  });

  it('flag gate: exemption is exact — nested /content/settings 404s, real exempt paths pass', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() }); // content disabled
    const q = `orgId=${ORG_ID}`;
    expect((await app.request(`/content/ingest-run/content/settings?${q}`, { method: 'POST' })).status).toBe(404);
    expect((await app.request(`/content/settings?${q}`)).status).toBe(200);
    expect((await app.request(`/content/jobs?${q}`)).status).not.toBe(404);
  });

  it('still accepts every known detector key', async () => {
    const { app } = makeApp({ db: fakeSettingsDb() });
    const res = await put(app, { dlpConfig: { detectors: {
      credit_card: 'block', iban: 'log', ssn: 'redact', api_key: 'off', email: 'log', phone: 'off',
    } } });
    expect(res.status).toBe(200);
  });
});

describe('content routes — admin job API (W3, exempt from the content flag gate)', () => {
  it('POST /content/jobs creates a manual job', async () => {
    const { app, ingestJobs } = makeApp();
    const res = await app.request(`/content/jobs?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ job: { id: 'job-1', orgId: ORG_ID }, created: true });
    expect(ingestJobs.ensureJob).toHaveBeenCalledWith(ORG_ID, {
      sourceId: undefined,
      crawlRunId: undefined,
      trigger: 'manual',
      force: false,
    });
  });

  it('POST /content/jobs with force uses the reingest trigger', async () => {
    const { app, ingestJobs } = makeApp();
    const res = await app.request(`/content/jobs?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId: '22222222-2222-4222-8222-222222222222', force: true }),
    });
    expect(res.status).toBe(200);
    expect(ingestJobs.ensureJob).toHaveBeenCalledWith(ORG_ID, {
      sourceId: '22222222-2222-4222-8222-222222222222',
      crawlRunId: undefined,
      trigger: 'reingest',
      force: true,
    });
  });

  it('POST /content/jobs/advance clamps budgetMs and batch and forwards to the runner', async () => {
    const { app, ingestRunner } = makeApp();
    const res = await app.request(`/content/jobs/advance?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ budgetMs: 999_999, batch: 999 }),
    });
    expect(res.status).toBe(400);
    expect(ingestRunner.advance).not.toHaveBeenCalled();

    const ok = await app.request(`/content/jobs/advance?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ budgetMs: 5000, batch: 10 }),
    });
    expect(ok.status).toBe(200);
    expect(ingestRunner.advance).toHaveBeenCalledWith(ORG_ID, { budgetMs: 5000, batch: 10 });
  });

  it('POST /content/jobs/advance defaults budget/batch when omitted', async () => {
    const { app, ingestRunner } = makeApp();
    const res = await app.request(`/content/jobs/advance?orgId=${ORG_ID}`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(ingestRunner.advance).toHaveBeenCalledWith(ORG_ID, { budgetMs: undefined, batch: undefined });
  });

  it('GET /content/jobs lists jobs for the org', async () => {
    const { app, ingestJobs } = makeApp();
    const res = await app.request(`/content/jobs?orgId=${ORG_ID}&limit=5`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobs: [{ id: 'job-1', orgId: ORG_ID }] });
    expect(ingestJobs.list).toHaveBeenCalledWith(ORG_ID, 5);
  });

  it('all three job endpoints work while content is disabled for the org', async () => {
    const { app, ingestJobs, ingestRunner } = makeApp({ db: fakeSettingsDb() }); // no row → disabled
    const create = await app.request(`/content/jobs?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(create.status).toBe(200);
    const advance = await app.request(`/content/jobs/advance?orgId=${ORG_ID}`, { method: 'POST' });
    expect(advance.status).toBe(200);
    const list = await app.request(`/content/jobs?orgId=${ORG_ID}`);
    expect(list.status).toBe(200);
    expect(ingestJobs.ensureJob).toHaveBeenCalled();
    expect(ingestRunner.advance).toHaveBeenCalled();
    expect(ingestJobs.list).toHaveBeenCalled();
  });

  it('403s all three job endpoints without partner/system scope (adminGate)', async () => {
    const { app } = makeApp({}, {
      user: { id: 'u1' }, scope: 'organization', orgId: ORG_ID, accessibleOrgIds: [ORG_ID],
    });
    const create = await app.request(`/content/jobs?orgId=${ORG_ID}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(create.status).toBe(403);
    const advance = await app.request(`/content/jobs/advance?orgId=${ORG_ID}`, { method: 'POST' });
    expect(advance.status).toBe(403);
    const list = await app.request(`/content/jobs?orgId=${ORG_ID}`);
    expect(list.status).toBe(403);
  });
});
