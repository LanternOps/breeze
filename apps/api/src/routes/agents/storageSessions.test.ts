import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { authenticateMock, resolveMock, renewMock, callMetric, objectsMetric, write } = vi.hoisted(() => ({
  authenticateMock: vi.fn(),
  resolveMock: vi.fn(),
  renewMock: vi.fn(),
  callMetric: vi.fn(),
  objectsMetric: vi.fn(),
  write: {
    live: vi.fn(),
    head: vi.fn(),
    resolve: vi.fn(),
    resume: vi.fn(),
    create: vi.fn(),
    complete: vi.fn(),
    abort: vi.fn(),
    list: vi.fn(),
    del: vi.fn(),
  },
}));

vi.mock('../../services/backupStorageWriteSessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/backupStorageWriteSessions')>();
  return {
    STORAGE_WRITE_DELETE_MAX_KEYS: 1000,
    isStorageDigest: actual.isStorageDigest,
    validateCompletedParts: actual.validateCompletedParts,
    headWriteSessionObjects: write.head,
    ensureWriteSessionLive: write.live,
    resolveWriteSessionObjects: write.resolve,
    resumeWriteSession: write.resume,
    createWriteSessionMultipart: write.create,
    completeWriteSessionMultipart: write.complete,
    abortWriteSessionMultipart: write.abort,
    listWriteSessionPrefix: write.list,
    deleteWriteSessionKeys: write.del,
  };
});

const contexts = vi.hoisted(() => ({ opened: [] as unknown[] }));
// The routes self-manage their DB context: one short org-scoped context per
// database phase, none held across a storage call.
vi.mock('../../db', () => ({
  withDbAccessContext: vi.fn(async (ctx: unknown, fn: () => Promise<unknown>) => {
    contexts.opened.push(ctx);
    return fn();
  }),
}));

vi.mock('../../services/backupMetrics', () => ({
  recordStorageSessionCall: callMetric,
  recordStorageSessionObjects: objectsMetric,
}));

vi.mock('../../services/backupStorageSessions', () => ({
  STORAGE_SESSION_HEADER: 'X-Breeze-Storage-Session',
  STORAGE_SESSION_MAX_BATCH: 100,
  authenticateStorageSession: authenticateMock,
  resolveStorageSessionObjects: resolveMock,
  renewStorageSession: renewMock,
}));

import { agentStorageSessionRoutes } from './storageSessions';

const SESSION_ID = '0b6f0c7e-3d2a-4f5b-9e1c-8a7d6c5b4a39';
const TOKEN = 's'.repeat(43);
const DEVICE = '33333333-3333-4333-8333-333333333333';
const ORG = '11111111-1111-4111-8111-111111111111';
const SESSION_ROW = { id: SESSION_ID, scope: 'snapshot_read' };

function buildApp(role: 'agent' | 'watchdog' = 'agent') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent' as never, { deviceId: DEVICE, orgId: ORG, agentId: 'agent-7c1d', role } as never);
    await next();
  });
  app.route('/', agentStorageSessionRoutes);
  return app;
}

const resolvePath = `/agent-7c1d/storage-sessions/${SESSION_ID}/objects:resolve`;
const renewPath = `/agent-7c1d/storage-sessions/${SESSION_ID}/renew`;

function post(path: string, body: unknown, headers: Record<string, string> = { 'X-Breeze-Storage-Session': TOKEN }, role: 'agent' | 'watchdog' = 'agent') {
  return buildApp(role).request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  contexts.opened.length = 0;
  authenticateMock.mockResolvedValue({ ok: true, session: SESSION_ROW });
  resolveMock.mockResolvedValue({
    status: 200,
    body: {
      objects: [{ key: 'snapshots/s/manifest.json', method: 'GET', url: 'https://storage.example/o', headers: {}, expiresAt: '2026-09-26T12:05:00Z' }],
      denied: [],
    },
  });
  renewMock.mockResolvedValue({ status: 200, body: { expiresAt: '2026-09-26T12:15:00Z' } });
});

describe('storage session resolve endpoint', () => {
  it('authenticates with the agent identity and the session header, then resolves the keys verbatim', async () => {
    // The request body the helper sends (resolveCall in the helper tests).
    const keys = ['snapshots/s/manifest.json', '', 'snapshots/s/files/A b%2F.txt'];
    const res = await post(resolvePath, { keys });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(authenticateMock).toHaveBeenCalledWith({ sessionId: SESSION_ID, token: TOKEN, agent: { deviceId: DEVICE, orgId: ORG }, op: 'resolve' });
    expect(contexts.opened).toEqual([
      expect.objectContaining({ scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG], accessiblePartnerIds: [] }),
    ]);
    expect(resolveMock).toHaveBeenCalledWith(SESSION_ROW, keys);
    expect(await res.json()).toMatchObject({ objects: [{ key: 'snapshots/s/manifest.json' }], denied: [] });
  });

  it('never reads the token from the query string', async () => {
    await post(`${resolvePath}?token=${TOKEN}`, { keys: ['k'] }, {});
    expect(authenticateMock).toHaveBeenCalledWith(expect.objectContaining({ token: undefined }));
  });

  it.each([
    ['a non-object body', '[]'],
    ['keys that are not an array', { keys: 'snapshots/s/manifest.json' }],
    ['an empty key list', { keys: [] }],
    ['more keys than the batch limit', { keys: Array.from({ length: 101 }, (_, i) => `k${i}`) }],
    ['a non-string key', { keys: ['a', 7] }],
    ['malformed JSON', '{"keys":'],
  ])('rejects %s with 400', async (_name, body) => {
    const res = await post(resolvePath, body);
    expect(res.status).toBe(400);
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 410])('passes an authentication refusal (%i) through without resolving', async (status) => {
    authenticateMock.mockResolvedValue({ ok: false, status, error: 'refused' });
    const res = await post(resolvePath, { keys: ['k'] });
    expect(res.status).toBe(status);
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('answers 429 with Retry-After when the budget is spent', async () => {
    resolveMock.mockResolvedValue({ status: 429, retryAfterSeconds: 30 });
    const res = await post(resolvePath, { keys: ['k'] });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('30');
  });

  it('refuses the watchdog credential', async () => {
    const res = await post(resolvePath, { keys: ['k'] }, { 'X-Breeze-Storage-Session': TOKEN }, 'watchdog');
    expect(res.status).toBe(403);
    expect(authenticateMock).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown operation', async () => {
    const res = await post(`/agent-7c1d/storage-sessions/${SESSION_ID}/objects:copy`, { keys: ['k'] });
    expect(res.status).toBe(404);
    expect(authenticateMock).not.toHaveBeenCalled();
  });
});

describe('storage session renew endpoint', () => {
  it('renews with the helper empty body', async () => {
    const res = await post(renewPath, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ expiresAt: '2026-09-26T12:15:00Z' });
    expect(renewMock).toHaveBeenCalledWith(SESSION_ROW);
  });

  it('passes 410 through', async () => {
    renewMock.mockResolvedValue({ status: 410, error: 'expired' });
    const res = await post(renewPath, {});
    expect(res.status).toBe(410);
  });

  // #11813: only a renew may re-arm the lapsed lease of an unused
  // verification read session, so only this endpoint names itself one.
  it('authenticates as a renew; every other endpoint does not', async () => {
    await post(renewPath, {});
    expect(authenticateMock).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'renew' }));
    await post(resolvePath, { keys: ['k'] });
    expect(authenticateMock).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'resolve' }));
    await buildApp().request(`/agent-7c1d/storage-sessions/${SESSION_ID}/object?key=k`, { headers: { 'X-Breeze-Storage-Session': TOKEN } });
    expect(authenticateMock).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'object' }));
    await post(`/agent-7c1d/storage-sessions/${SESSION_ID}/multipart:create`, { key: 'k' });
    expect(authenticateMock).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'write' }));
    expect(authenticateMock).toHaveBeenCalledTimes(4);
  });

  it('answers a renew throttled by the session call budget 429 with its Retry-After', async () => {
    renewMock.mockResolvedValue({ status: 429, retryAfterSeconds: 3 });
    const res = await post(renewPath, {});
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('3');
  });
});

describe('storage session single-object compatibility endpoint', () => {
  it('redirects to the resolved object URL', async () => {
    const key = 'snapshots/s/files/a b.txt';
    resolveMock.mockResolvedValue({
      status: 200,
      body: { objects: [{ key, method: 'GET', url: 'https://storage.example/o?sig=1', headers: {}, expiresAt: '2026-09-26T12:05:00Z' }], denied: [] },
    });
    const res = await buildApp().request(`/agent-7c1d/storage-sessions/${SESSION_ID}/object?key=${encodeURIComponent(key)}`, {
      headers: { 'X-Breeze-Storage-Session': TOKEN },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://storage.example/o?sig=1');
    expect(resolveMock).toHaveBeenCalledWith(SESSION_ROW, [key]);
  });

  it('refuses a key outside the authorized set', async () => {
    resolveMock.mockResolvedValue({ status: 200, body: { objects: [], denied: ['x'] } });
    const res = await buildApp().request(`/agent-7c1d/storage-sessions/${SESSION_ID}/object?key=x`, {
      headers: { 'X-Breeze-Storage-Session': TOKEN },
    });
    expect(res.status).toBe(403);
  });

  it('requires a key', async () => {
    const res = await buildApp().request(`/agent-7c1d/storage-sessions/${SESSION_ID}/object`, {
      headers: { 'X-Breeze-Storage-Session': TOKEN },
    });
    expect(res.status).toBe(400);
  });
});

describe('storage session call telemetry', () => {
  it('counts a resolved call and the objects it returned', async () => {
    const res = await post(resolvePath, { keys: ['snapshots/s/manifest.json'] });
    expect(res.status).toBe(200);
    expect(callMetric.mock.calls).toEqual([['snapshot_read', 'resolve', 200]]);
    expect(objectsMetric.mock.calls).toEqual([['snapshot_read', 'GET', 1]]);
  });

  it('counts a renew that found the session expired', async () => {
    renewMock.mockResolvedValue({ status: 410, error: 'expired' });
    const res = await post(renewPath, {});
    expect(res.status).toBe(410);
    expect(callMetric.mock.calls).toEqual([['snapshot_read', 'renew', 410]]);
    expect(objectsMetric).not.toHaveBeenCalled();
  });

  it('counts a call whose session could not be authenticated under the read scope', async () => {
    authenticateMock.mockResolvedValue({ ok: false, status: 401, error: 'refused' });
    const res = await post(resolvePath, { keys: ['k'] });
    expect(res.status).toBe(401);
    expect(callMetric.mock.calls).toEqual([['snapshot_read', 'resolve', 401]]);
  });

  it('counts a malformed body and a throttled call', async () => {
    await post(resolvePath, { keys: [] });
    resolveMock.mockResolvedValue({ status: 429, retryAfterSeconds: 30 });
    await post(resolvePath, { keys: ['k'] });
    expect(callMetric.mock.calls).toEqual([
      ['snapshot_read', 'resolve', 400],
      ['snapshot_read', 'resolve', 429],
    ]);
    expect(objectsMetric).not.toHaveBeenCalled();
  });

  it('counts a call that failed with an error as 500', async () => {
    resolveMock.mockRejectedValue(new Error('database unavailable'));
    const res = await post(resolvePath, { keys: ['k'] });
    expect(res.status).toBe(500);
    expect(callMetric.mock.calls).toEqual([['snapshot_read', 'resolve', 500]]);
  });

  it('counts the compatibility single-object call', async () => {
    const key = 'snapshots/s/manifest.json';
    resolveMock.mockResolvedValue({
      status: 200,
      body: { objects: [{ key, method: 'GET', url: 'https://storage.example/o', headers: {}, expiresAt: '2026-09-26T12:05:00Z' }], denied: [] },
    });
    const res = await buildApp().request(`/agent-7c1d/storage-sessions/${SESSION_ID}/object?key=${encodeURIComponent(key)}`, {
      headers: { 'X-Breeze-Storage-Session': TOKEN },
    });
    expect(res.status).toBe(302);
    expect(callMetric.mock.calls).toEqual([['snapshot_read', 'object', 302]]);
    expect(objectsMetric.mock.calls).toEqual([['snapshot_read', 'GET', 1]]);
  });

  it('does not count an unknown operation', async () => {
    await post(`/agent-7c1d/storage-sessions/${SESSION_ID}/objects:copy`, { keys: ['k'] });
    expect(callMetric).not.toHaveBeenCalled();
  });
});

describe('write-scoped storage session endpoints', () => {
  const WRITE_ROW = { id: SESSION_ID, scope: 'snapshot_write' };
  const RESERVATION = { snapshotId: 'snapshot-20261108T120000Z-0123456789abcdef01234567', state: 'reserved' };
  const base = `/agent-7c1d/storage-sessions/${SESSION_ID}`;

  beforeEach(() => {
    authenticateMock.mockResolvedValue({ ok: true, session: WRITE_ROW });
    write.live.mockResolvedValue({ ok: true, reservation: RESERVATION });
  });

  it('refuses every write operation on a read session', async () => {
    authenticateMock.mockResolvedValue({ ok: true, session: SESSION_ROW });
    for (const op of ['snapshot:resume', 'multipart:create', 'multipart:complete', 'multipart:abort', 'objects:list', 'objects:delete', 'objects:head']) {
      const res = await post(`${base}/${op}`, { key: 'k' });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'scope_mismatch' });
    }
    const res = await post(`${base}/objects:resolve`, { requests: [{ method: 'PUT', key: 'k', size: 1 }] });
    expect(res.status).toBe(403);
    expect(write.resolve).not.toHaveBeenCalled();
    expect(write.create).not.toHaveBeenCalled();
  });

  it('refuses a read-shaped resolve on a write session', async () => {
    const res = await post(`${base}/objects:resolve`, { keys: ['k'] });
    expect(res.status).toBe(403);
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('re-checks the job and reservation on every call', async () => {
    write.live.mockResolvedValue({ ok: false, status: 410, error: 'gone' });
    const res = await post(`${base}/multipart:create`, { key: 'k' });
    expect(res.status).toBe(410);
    expect(write.create).not.toHaveBeenCalled();
  });

  it('resolves write requests against the live reservation and counts URLs by method', async () => {
    write.resolve.mockResolvedValue({
      status: 200,
      body: { objects: [{ key: 'k', method: 'PUT', url: 'https://s/o', headers: { 'content-length': '1' }, expiresAt: 'x' }], denied: [] },
    });
    const requests = [
      { method: 'PUT', key: 'k', size: 1 },
      { method: 'UPLOAD_PART', key: 'k2', uploadId: 'u', partNumber: 2, size: 5 },
      { method: 'GET', key: 'k3' },
    ];
    const res = await post(`${base}/objects:resolve`, { requests });
    expect(res.status).toBe(200);
    expect(write.resolve).toHaveBeenCalledWith(WRITE_ROW, RESERVATION, requests);
    expect(objectsMetric).toHaveBeenCalledWith('snapshot_write', 'PUT', 1);
    expect(callMetric).toHaveBeenCalledWith('snapshot_write', 'resolve', 200);
  });

  it('rejects malformed write requests before touching storage', async () => {
    for (const requests of [[], [{ method: 'DELETE', key: 'k' }], [{ method: 'PUT', key: 'k' }], [{ method: 'UPLOAD_PART', key: 'k', size: 1 }]]) {
      const res = await post(`${base}/objects:resolve`, { requests });
      expect(res.status).toBe(400);
    }
    expect(write.resolve).not.toHaveBeenCalled();
  });

  it('forwards throttling with Retry-After', async () => {
    write.list.mockResolvedValue({ status: 429, code: 'throttled', retryAfterSeconds: 7 });
    const res = await post(`${base}/objects:list`, { prefix: 'snapshots/x/' });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('7');
  });

  it('validates multipart completion parts', async () => {
    const res = await post(`${base}/multipart:complete`, { key: 'k', uploadId: 'u', parts: [{ partNumber: 1, etag: 'a' }, { partNumber: 1, etag: 'b' }] });
    expect(res.status).toBe(400);
    write.complete.mockResolvedValue({ status: 412, code: 'object_exists' });
    const ok = await post(`${base}/multipart:complete`, { key: 'k', uploadId: 'u', parts: [{ partNumber: 1, etag: 'a' }] });
    expect(ok.status).toBe(412);
    expect(write.complete).toHaveBeenCalledWith(WRITE_ROW, 'k', 'u', [{ partNumber: 1, etag: 'a' }], expect.any(Function));
    expect(callMetric).toHaveBeenCalledWith('snapshot_write', 'multipart_complete', 412);
  });

  it('passes resume, abort and delete through', async () => {
    write.resume.mockResolvedValue({ status: 200, body: { snapshotId: 'j', mode: 'write' } });
    expect((await post(`${base}/snapshot:resume`, { snapshotId: 'j' })).status).toBe(200);
    expect(write.resume).toHaveBeenCalledWith(WRITE_ROW, 'j', expect.any(Function));
    write.abort.mockResolvedValue({ status: 200, body: {} });
    expect((await post(`${base}/multipart:abort`, { key: 'k', uploadId: 'u' })).status).toBe(200);
    write.del.mockResolvedValue({ status: 200, body: { deleted: ['k'], denied: [], failed: [] } });
    expect((await post(`${base}/objects:delete`, { keys: ['k'] })).status).toBe(200);
    expect(write.del).toHaveBeenCalledWith(WRITE_ROW, ['k'], expect.any(Function));
    expect((await post(`${base}/objects:delete`, { keys: [] })).status).toBe(400);
  });

  const sha256 = Buffer.alloc(32, 1).toString('base64');
  const md5 = Buffer.alloc(16, 2).toString('base64');
  const put = { method: 'PUT', key: 'k', size: 5 };
  const part = { ...put, method: 'UPLOAD_PART', uploadId: 'u', partNumber: 1 };

  it('preserves each digest through write resolve', async () => {
    const requests = [{ ...put, sha256 }, { ...put, md5 }, { ...part, sha256 }];
    write.resolve.mockResolvedValue({ status: 200, body: { objects: [], denied: [] } });
    expect((await post(resolvePath, { requests })).status).toBe(200);
    expect(write.resolve).toHaveBeenCalledWith(WRITE_ROW, RESERVATION, requests);
  });

  it('rejects ambiguous, malformed or unsupported digests before signing any entry', async () => {
    for (const bad of [{ ...part, md5 }, { ...put, md5, sha256 }, { ...put, md5: null },
      { ...put, sha256: md5 }, { ...put, md5: 'A'.repeat(21) + 'B==' }, { ...put, sha256: '!'.repeat(44) }]) {
      const res = await post(resolvePath, { requests: [put, bad] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_digest' });
    }
    expect(write.resolve).not.toHaveBeenCalled();
  });

  it('opts into SHA256 at create and rejects unsupported algorithms', async () => {
    write.create.mockResolvedValue({ status: 200, body: { uploadId: 'u' } });
    const path = base + '/multipart:create';
    expect((await post(path, { key: 'k', checksumAlgorithm: 'MD5' })).status).toBe(400);
    expect((await post(path, { key: 'k', checksumAlgorithm: 'SHA256' })).status).toBe(200);
    expect(write.create).toHaveBeenCalledWith(WRITE_ROW, 'k', expect.any(Function), undefined, 'SHA256');
  });

  it('returns 400 invalid_digest for malformed SHA256 on multipart completion', async () => {
    const res = await post(base + '/multipart:complete', {
      key: 'k', uploadId: 'u', parts: [{ partNumber: 1, etag: 'e', sha256: 'bad' }],
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_digest', code: 'invalid_digest' });
    expect(write.complete).not.toHaveBeenCalled();
  });

  it('returns per-key forbidden with HTTP 200 and meters only returned HEAD objects', async () => {
    const body = {
      objects: [{ key: 'k', size: 5, sha256, etag: null }],
      denied: [{ key: 'other', code: 'forbidden' }],
    };
    write.head.mockResolvedValue({ status: 200, body });
    const res = await post(base + '/objects:head', { keys: ['k', 'other'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
    expect(callMetric.mock.calls).toEqual([['snapshot_write', 'head', 200]]);
    expect(objectsMetric.mock.calls).toEqual([['snapshot_write', 'HEAD', 1]]);
  });

  it('includes both retry intervals on a HEAD bucket refusal', async () => {
    write.head.mockResolvedValue({ status: 429, code: 'throttled', retryAfterSeconds: 1, retryAfterMs: 80 });
    const res = await post(base + '/objects:head', { keys: ['k'] });
    expect(res.headers.get('Retry-After')).toBe('1');
    expect(res.headers.get('X-Retry-After-Ms')).toBe('80');
    expect(res.headers.get('X-Breeze-Head-Objects-Per-Second')).toBe('1000');
  });

  it('forwards a bounded head batch only after the live check', async () => {
    const path = base + '/objects:head';
    const body = { objects: [{ key: 'k', size: 5, sha256, etag: '"e"' }], denied: [] };
    write.head.mockResolvedValue({ status: 200, body });
    for (const keys of [[], [1], Array(101).fill('k')]) expect((await post(path, { keys })).status).toBe(400);
    expect(write.head).not.toHaveBeenCalled();
    const res = await post(path, { keys: ['k'] });
    expect(await res.json()).toEqual(body);
    expect(res.headers.get('X-Breeze-Head-Objects-Per-Second')).toBe('1000');
    expect(write.head).toHaveBeenCalledWith(WRITE_ROW, RESERVATION, ['k'], expect.any(Function), undefined, expect.any(AbortSignal));
    write.live.mockResolvedValue({ ok: false, status: 410, error: 'expired' });
    expect((await post(path, { keys: ['k'] })).status).toBe(410);
    expect(write.head).toHaveBeenCalledTimes(1);
  });
});
