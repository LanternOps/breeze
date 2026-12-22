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
const rateLimiter = vi.hoisted(() => vi.fn());
vi.mock('./rate-limit', () => ({ rateLimiter }));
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
    leftJoin: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
  });
  select.mockReturnValueOnce(q);
  return q;
}

beforeEach(() => {
  vi.resetAllMocks();
  rateLimiter.mockResolvedValue({ allowed: true });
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

it('pairs like units for current and legacy series', async () => {
  const row = { ...series, filesCovered: 10, filesInventoried: 12, inventoryComplete: true };
  rows([{ ...row, filesCoveredOnly: 0 }, row]);
  expect((await read(status)).data).toMatchObject([
    { filesCovered: 0, filesInventoried: 12 },
    { filesCovered: 10, filesInventoried: 12 },
  ]);
});

it('keeps the working checkpoint id private while reporting series progress', async () => {
  rows([{ ...series, privateBase: true }, { ...series, privateBase: false }]);
  const { data } = await read(status);
  expect(data[0].baseSnapshotDbId).toBeNull();
  expect(data[1].baseSnapshotDbId).toBe(series.baseSnapshotDbId);
});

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
  expect(result).toMatchObject({ truncated: true, pathsClipped: true });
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
  expect(await read(outstanding)).toMatchObject({ truncated: false, pathsClipped: true });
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

it('filters the series query itself by the requested device', async () => {
  rows([{ id: deviceId }]);
  const list = rows([series]);
  expect((await read({ ...status, deviceId })).data[0].id).toBe(seriesId);
  const query = new PgDialect().sqlToQuery(list.where.mock.calls[0]![0]);
  const binding = query.sql.match(/"backup_seed_series"."device_id" = \$(\d+)/);
  expect(binding).toBeTruthy();
  expect(query.params[Number(binding![1]) - 1]).toBe(deviceId);
});

it.each([status, outstanding])('excludes parked devices from $action', async input => {
  const lookup = rows([]);
  await read(input);
  const { sql } = new PgDialect().sqlToQuery(lookup.where.mock.calls[0]![0]);
  expect(sql).toContain(`NOT EXISTS (SELECT 1 FROM organizations parked_org WHERE parked_org.id = "devices"."org_id" AND parked_org.type = 'unassigned_pool')`);
});

it('refuses a series belonging to another device before looking up its snapshot', async () => {
  rows([{ series }]);
  expect(await read({ ...outstanding, deviceId: randomUUID() })).toEqual({ error: 'Series not found' });
  expect(select).toHaveBeenCalledTimes(1);
  expect(open).not.toHaveBeenCalled();
});

it('charges checkpoint downloads to the organization and user', async () => {
  manifest({});
  await read(outstanding);
  expect(rateLimiter).toHaveBeenCalledWith(expect.anything(), `backup-seed-outstanding:${orgId}:${auth.user.id}`,
    2, 300, 1, { refundOnReject: true });
});

it('returns the wait in seconds without downloading a rate-limited manifest', async () => {
  manifest({});
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    rateLimiter.mockResolvedValue({ allowed: false, resetAt: new Date(Date.now() + 29500) });
    expect(await read(outstanding)).toEqual({ error: expect.stringMatching(/too many/i), retryAfter: 30 });
  } finally {
    clock.mockRestore();
  }
  expect(open).not.toHaveBeenCalled();
});

it('explains how to check backup history when no first backup is running', async () => {
  rows([]);
  expect(await read(status)).toMatchObject({ data: [], message: expect.stringMatching(/no first backup in progress.*list_jobs.*get_backup_status/i) });
});

it('distinguishes no checkpoint yet from a checkpoint with no omissions', async () => {
  rows([{ series: { ...series, epoch: 0 } }]);
  expect(await read(outstanding)).toMatchObject({ data: [], message: expect.stringMatching(/no checkpoint yet/i) });
  expect(open).not.toHaveBeenCalled();
});

it('describes both empty answers to the model', () => {
  expect(tool.definition.description).toMatch(/no first backup in progress.*list_jobs.*get_backup_status.*no checkpoint yet/i);
});
