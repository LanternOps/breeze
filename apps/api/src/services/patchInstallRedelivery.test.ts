import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const calls: string[] = [];
  const selectQueue: unknown[][] = [];
  const executed: unknown[] = [];
  const projections: unknown[] = [];
  const leftJoins: unknown[][] = [];
  function chain(rows: unknown[]) {
    const c: Record<string, unknown> = {};
    const pass = () => c;
    c.from = pass;
    c.leftJoin = (...args: unknown[]) => {
      leftJoins.push(args);
      return c;
    };
    c.where = pass;
    c.orderBy = pass;
    c.limit = pass;
    c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return c;
  }
  return {
    calls,
    selectQueue,
    executed,
    projections,
    leftJoins,
    select: vi.fn((projection?: unknown) => {
      calls.push('select');
      projections.push(projection);
      return chain(selectQueue.shift() ?? []);
    }),
    execute: vi.fn(async (q: unknown) => {
      calls.push('execute');
      executed.push(q);
      return [];
    }),
  };
});

vi.mock('../db', () => ({ db: { select: h.select, execute: h.execute } }));

import { PgDialect } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';
import { devicePatches } from '../db/schema';
import { findEarlierPatchInstall } from './patchInstallRedelivery';

const dialect = new PgDialect();

const JOB = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';

function sqlText(q: unknown): string {
  const chunks = (q as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks
    .map((c) => (typeof c === 'object' && c !== null && 'value' in c ? (c as { value: string[] }).value.join('') : String(c)))
    .join('');
}

beforeEach(() => {
  h.calls.length = 0;
  h.selectQueue.length = 0;
  h.executed.length = 0;
  h.projections.length = 0;
  h.leftJoins.length = 0;
  h.select.mockClear();
  h.execute.mockClear();
});

describe('findEarlierPatchInstall', () => {
  it('takes the per job and device lock before it looks for an earlier install', async () => {
    h.selectQueue.push([], []);
    await findEarlierPatchInstall(JOB, DEVICE);
    expect(h.calls).toEqual(['execute', 'select', 'select']);
    expect(sqlText(h.executed[0])).toContain('pg_advisory_xact_lock');
  });

  it('reports none when no install was sent for this job and device', async () => {
    h.selectQueue.push([], []);
    await expect(findEarlierPatchInstall(JOB, DEVICE)).resolves.toEqual({ kind: 'none' });
  });

  it('reports recorded for a device that was skipped without an install', async () => {
    h.selectQueue.push([], [{ id: 'result-1' }]);
    await expect(findEarlierPatchInstall(JOB, DEVICE)).resolves.toEqual({ kind: 'recorded', commandId: null });
  });

  it('reports recorded when the device already has result rows for the job', async () => {
    h.selectQueue.push([{ id: 'cmd-1', payload: { patchJobId: JOB, patchIds: ['p1'] } }]);
    h.selectQueue.push([{ id: 'result-1' }]);
    await expect(findEarlierPatchInstall(JOB, DEVICE)).resolves.toEqual({ kind: 'recorded', commandId: 'cmd-1' });
  });

  it('reports in flight with the patch set the earlier command carried when nothing is recorded yet', async () => {
    h.selectQueue.push([{
      id: 'cmd-1',
      payload: {
        patchJobId: JOB,
        patchIds: ['p1', 'p2'],
        patches: [{ id: 'p1', externalId: 'KB1' }, { id: 'p2', externalId: null }],
      },
    }]);
    h.selectQueue.push([]); // no result rows
    h.selectQueue.push([{ id: 'p1', requiresReboot: true }, { id: 'p2', requiresReboot: false }]);

    await expect(findEarlierPatchInstall(JOB, DEVICE)).resolves.toEqual({
      kind: 'in_flight',
      commandId: 'cmd-1',
      approvedPatches: [
        { patchId: 'p1', externalId: 'KB1', requiresReboot: true },
        { patchId: 'p2', externalId: null, requiresReboot: false },
      ],
    });
  });

  it('reads the reboot flag this device reported, the shared one only when it reported none', async () => {
    h.selectQueue.push([{ id: 'cmd-1', payload: { patchJobId: JOB, patchIds: ['p1'], patches: [] } }]);
    h.selectQueue.push([]);
    h.selectQueue.push([{ id: 'p1', requiresReboot: true }]);

    await findEarlierPatchInstall(JOB, DEVICE);

    const projection = h.projections[2] as { requiresReboot: SQL };
    const rebootSql = dialect.sqlToQuery(sql`${projection.requiresReboot}`).sql;
    expect(rebootSql).toContain('COALESCE("device_patches"."reported_requires_reboot", "patches"."requires_reboot")');
    expect(h.leftJoins).toHaveLength(1);
    const [joined, on] = h.leftJoins[0] as [unknown, SQL];
    expect(joined).toBe(devicePatches);
    const onQuery = dialect.sqlToQuery(on);
    expect(onQuery.sql).toContain('"device_patches"."patch_id" = "patches"."id"');
    expect(onQuery.sql).toContain('"device_patches"."device_id" = $1');
    expect(onQuery.params).toEqual([DEVICE]);
  });

  it('keeps a patch whose catalog row is gone, without a reboot flag', async () => {
    h.selectQueue.push([{ id: 'cmd-1', payload: { patchJobId: JOB, patchIds: ['p1'], patches: [] } }]);
    h.selectQueue.push([]);
    h.selectQueue.push([]);

    await expect(findEarlierPatchInstall(JOB, DEVICE)).resolves.toEqual({
      kind: 'in_flight',
      commandId: 'cmd-1',
      approvedPatches: [{ patchId: 'p1', externalId: null, requiresReboot: false }],
    });
  });
});
