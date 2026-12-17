import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { registerBackupTools } from './aiToolsBackup';
import { fenceRegisteredRawTextFields, RAW_TEXT_FIELDS_BY_TOOL } from './aiToolOutput';
import { backupToolSchemas } from './aiToolSchemasBackup';

const { select, open, context } = vi.hoisted(() => ({ select: vi.fn(), open: vi.fn(), context: { held: false } }));
vi.mock('../db', () => ({
  db: { select },
  runOutsideDbContext: vi.fn(), withDbTransactionIfHeld: vi.fn(),
  hasDbAccessContext: () => context.held,
  withDbAccessContext: async (_ctx: unknown, fn: () => Promise<unknown>) => {
    context.held = true;
    try { return await fn(); } finally { context.held = false; }
  },
}));
vi.mock('./backupSnapshotStorage', () => ({
  openBackupObjectStream: open, MANIFEST_STREAM_MAX_BYTES: 1024 ** 3,
  backupSnapshotManifestKey: () => 'manifest.json',
}));
vi.mock('./recoveryBootstrap', () => ({
  resolveSnapshotProviderConfig: async () => ({ providerType: 's3', providerConfig: { bucket: 'bucket' } }),
}));
vi.mock('./rate-limit', () => ({ rateLimiter: async () => ({ allowed: true }) }));
vi.mock('./redis', () => ({ getRedis: () => ({}) }));

const orgId = randomUUID(), siteId = randomUUID(), deviceId = randomUUID(), seriesId = randomUUID();
const auth = {
  principal: { kind: 'user_session' }, user: { id: randomUUID() }, scope: 'organization', orgId, accessibleOrgIds: [orgId],
  canAccessOrg: (id: string) => id === orgId, allowedSiteIds: [siteId], allowedDeviceIds: [deviceId],
} as unknown as AuthContext;
const series = { id: seriesId, orgId, deviceId, hold: 'stalled', holdReason: 'not_converging',
  bytesCovered: 20, epoch: 1, baseSnapshotDbId: randomUUID(), storageIdentity: 's3::::bucket', outstandingFiles: 1 };
const registry = new Map<string, AiTool>();
registerBackupTools(registry);
const tool = registry.get('query_backups')!;
const status = { action: 'list_seed_series' };
const outstanding = { action: 'list_seed_outstanding', seriesId };
const read = async (input: Record<string, unknown>) => JSON.parse(await tool.handler(input, auth));

function rows(values: unknown[]) {
  const q = Object.assign(Promise.resolve(values), {
    from: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(), innerJoin: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
  });
  select.mockReturnValueOnce(q);
  return q;
}

beforeEach(() => {
  vi.resetAllMocks();
  context.held = false;
});

it('registers read-only actions and requires a series for outstanding files', () => {
  const schema = backupToolSchemas.query_backups!;
  for (const input of [status, outstanding]) expect(schema.safeParse(input).success).toBe(true);
  for (const action of [outstanding.action, 'pause', 'resume']) expect(schema.safeParse({ action }).success).toBe(false);
  expect(tool.selfManagedDbContext).toEqual([outstanding.action]);
  for (const field of ['path', 'holdReason']) expect(RAW_TEXT_FIELDS_BY_TOOL.query_backups?.has(field)).toBe(true);
});

it('refuses a different organization before querying', async () => {
  expect((await read({ ...status, orgId: randomUUID() })).error).toMatch(/orgId/);
  expect(select).not.toHaveBeenCalled();
});

it.each([[{ ...status, deviceId }, 'Device not found'], [outstanding, 'Series not found']] as const)(
  'hides missing and out-of-site objects for %j', async (input, message) => {
    const q = rows([]);
    expect((await read(input)).error).toContain(message);
    expect(new PgDialect().sqlToQuery(q.where.mock.calls[0]![0]).params).toEqual(expect.arrayContaining([orgId, siteId, deviceId]));
    expect(open).not.toHaveBeenCalled();
  },
);

it('limits open series and projects progress and stall details without storage internals', async () => {
  const q = rows([series, series]);
  const result = await read({ ...status, limit: 1 });
  expect(result).toMatchObject({ data: [{ id: seriesId, bytesCovered: 20, hold: 'stalled', holdReason: 'not_converging' }], truncated: true });
  expect(result.data[0]).not.toHaveProperty('storageIdentity');
  const sql = new PgDialect().sqlToQuery(q.where.mock.calls[0]![0]);
  expect(sql.params).toEqual(expect.arrayContaining([orgId, siteId, deviceId]));
  expect(sql.sql).toContain('"closed_at" is null');
  expect(q.limit).toHaveBeenCalledWith(2);
});

function manifest(fields: object, count = 1) {
  const bytes = Buffer.from(JSON.stringify({ id: 'snap', files: [], ...fields }));
  const lookup = rows([{ series: { ...series, outstandingFiles: count } }]);
  lookup.from.mockImplementation(function (this: typeof lookup) {
    if (!context.held) throw Error('missing RLS transaction');
    return this;
  });
  rows([{ snapshotId: 'snap', keyLayout: 'prefixed_flat', keyPrefix: 'original',
    manifestSha256: createHash('sha256').update(bytes).digest('hex') }]);
  open.mockImplementation(() => {
    if (context.held) throw Error('transaction held');
    return Readable.from([bytes]);
  });
}

it('clips customer paths and preserves reasons and manifest truncation after commit', async () => {
  manifest({ coverage: { outstanding: Array(101).fill({ path: 'x'.repeat(1000), reason: 'unreadable' }) } });
  const result = await read(outstanding);
  expect(result.truncated).toBe(true);
  expect(result.data.length).toBeGreaterThan(0);
  expect(JSON.stringify(result).length).toBeLessThan(8000);
  expect(result.data[0].path.length).toBeLessThan(520);
  expect(result.data[0].reason).toBe('unreadable');
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: 1024 ** 3 }));
});

it('preserves a partial manifest even when the visible entries fit and sanitizes machine text', async () => {
  manifest({ coverage: { outstanding: [{ path: 'file\u200bname', reason: 'too_large_for_session' }] } }, 2);
  const result = await read(outstanding);
  expect(fenceRegisteredRawTextFields('query_backups', result)).toEqual({
    data: [{ path: 'filename', reason: 'too_large_for_session' }], truncated: true,
  });
});

it('distinguishes a complete list from clipped paths', async () => {
  const reason = 'set_aside_after_crashes';
  manifest({ coverage: { outstanding: [{ path: 'file', reason }] } });
  expect(await read(outstanding)).toEqual({ data: [{ path: 'file', reason }], truncated: false });
  manifest({ coverage: { outstanding: [{ path: 'x'.repeat(513), reason }] } });
  expect((await read(outstanding)).truncated).toBe(true);
});

it('refuses segmented manifests', async () => {
  manifest({ formatVersion: 4 });
  expect((await read(outstanding)).error).toContain('not supported');
});

it('refuses a caller holding a transaction', async () => {
  context.held = true;
  expect((await read(outstanding)).error).toContain('transaction');
  expect(select).not.toHaveBeenCalled();
});
