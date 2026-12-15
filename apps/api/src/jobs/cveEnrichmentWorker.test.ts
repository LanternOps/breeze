import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queryOsvForPackage, mockRows, updateSet, updateWhere, ctx, limitArgs, selectProjections, workerProcessor } = vi.hoisted(() => ({
  ctx: { depth: 0, osvDepths: [] as number[], updateDepths: [] as number[], selectDepths: [] as number[] },
  limitArgs: [] as number[],
  selectProjections: [] as Array<Record<string, unknown>>,
  workerProcessor: { current: undefined as undefined | ((job: { name: string; data: unknown }) => Promise<unknown>) },
  queryOsvForPackage: vi.fn(),
  mockRows: [
    {
      patchId: 'p1',
      catalogId: 'cat-1',
      packageId: 'Mozilla.Firefox',
      currentSeverity: 'moderate',
      currentCveIds: null as string[] | null,
      defaultSeverity: 'moderate',
      ecosystem: 'test-ecosystem',
      version: '120.0',
    },
  ] as Array<Record<string, unknown>>,
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
}));

const updateChain = {
  set: (args: unknown) => {
    updateSet(args);
    ctx.updateDepths.push(ctx.depth);
    return { where: (condition: unknown) => { updateWhere(condition); return Promise.resolve(undefined); } };
  },
};

vi.mock('drizzle-orm', () => ({
  eq: (left: unknown, right: unknown) => ({ op: 'eq', left, right }),
  and: (...args: unknown[]) => ({ op: 'and', args }),
  isNotNull: (col: unknown) => ({ op: 'isNotNull', col }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    strings: Array.from(strings),
    values,
  }),
}));

vi.mock('../db/schema', () => ({
  patches: {
    id: 'patches.id',
    source: 'patches.source',
    severity: 'patches.severity',
    packageId: 'patches.packageId',
    version: 'patches.version',
    metadata: 'patches.metadata',
    cveIds: 'patches.cveIds',
    updatedAt: 'patches.updatedAt',
    curatedCatalogId: 'patches.curatedCatalogId',
  },
  thirdPartyPackageCatalog: {
    id: 'cat.id',
    source: 'cat.source',
    packageId: 'cat.packageId',
    osvEcosystem: 'cat.osvEcosystem',
  },
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn((projection: Record<string, unknown>) => {
      selectProjections.push(projection);
      ctx.selectDepths.push(ctx.depth);
      return {
        from: (_table: unknown) => ({
          innerJoin: (_table2: unknown, _on: unknown) => ({
            where: (_where: unknown) => ({
              limit: (limit: number) => { limitArgs.push(limit); return Promise.resolve(mockRows); },
            }),
          }),
        }),
      };
    }),
    update: vi.fn(() => updateChain),
  },
  // Tracks how many DB contexts are open, so a test can prove where each
  // statement and each OSV call ran.
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
    ctx.depth++;
    try { return await fn(); } finally { ctx.depth--; }
  },
  runOutsideDbContext: async (fn: () => Promise<unknown>) => {
    const saved = ctx.depth;
    ctx.depth = 0;
    try { return await fn(); } finally { ctx.depth = saved; }
  },
}));

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {
    on = vi.fn();
    close = vi.fn();
    constructor(_name: string, processor: typeof workerProcessor.current) {
      workerProcessor.current = processor;
    }
  },
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
}));

vi.mock('../services/osvClient', () => ({
  queryOsvForPackage: (...args: unknown[]) => { ctx.osvDepths.push(ctx.depth); return queryOsvForPackage(...args); },
  OsvRateLimitError: class OsvRateLimitError extends Error {},
  OsvServerError: class OsvServerError extends Error {},
}));

import { createCveEnrichmentWorker, runCveEnrichmentBatch } from './cveEnrichmentWorker';

const BASE_ROW = { ...mockRows[0] };

beforeEach(() => {
  mockRows[0] = { ...BASE_ROW };
  queryOsvForPackage.mockReset();
  updateSet.mockReset();
  updateWhere.mockReset();
  selectProjections.length = 0;
  ctx.depth = 0;
  ctx.osvDepths = [];
  ctx.updateDepths = [];
  ctx.selectDepths = [];
  limitArgs.length = 0;
});

describe('cve enrichment worker job', () => {
  const runJob = (data: unknown) => {
    createCveEnrichmentWorker();
    return workerProcessor.current!({ name: 'enrich', data });
  };

  it('clamps the row limit a job carries', async () => {
    queryOsvForPackage.mockResolvedValue({ cveIds: [], maxSeverity: null });
    await runJob({ limit: 1_000_000 });
    await runJob({ limit: -5 });
    await runJob({ limit: 'many' });
    await runJob({});
    expect(limitArgs).toEqual([100, 1, 100, 100]);
  });

  it('calls OSV with no database context held, and reads and writes in short contexts', async () => {
    queryOsvForPackage.mockResolvedValue({ cveIds: ['CVE-2024-1'], maxSeverity: 'critical' });
    await runJob({ limit: 10 });
    expect(ctx.osvDepths).toEqual([0]);
    expect(ctx.selectDepths).toEqual([1]);
    expect(ctx.updateDepths).toEqual([1]);
  });
});

describe('runCveEnrichmentBatch', () => {
  // The catalog entry can be deleted while OSV answers; its delete clears the
  // row's classification and unmarks it. The write is bound to the same
  // entry, so it matches nothing once the row is no longer marked by it.
  it('writes only while the row is still marked by the catalog entry it read', async () => {
    queryOsvForPackage.mockResolvedValue({ cveIds: ['CVE-2024-1'], maxSeverity: 'critical' });

    await runCveEnrichmentBatch();

    expect(updateWhere).toHaveBeenCalledTimes(1);
    expect(updateWhere.mock.calls[0]![0]).toEqual({
      op: 'and',
      args: [
        { op: 'eq', left: 'patches.id', right: 'p1' },
        { op: 'eq', left: 'patches.curatedCatalogId', right: 'cat-1' },
      ],
    });
  });

  it('writes cve_ids and bumps severity when OSV severity is higher', async () => {
    queryOsvForPackage.mockResolvedValue({
      cveIds: ['CVE-2024-1', 'CVE-2024-2'],
      maxSeverity: 'critical',
    });

    const summary = await runCveEnrichmentBatch();

    expect(summary).toEqual({ scanned: 1, updated: 1, errors: 0 });
    expect(queryOsvForPackage).toHaveBeenCalledWith({
      ecosystem: 'test-ecosystem',
      name: 'Mozilla.Firefox',
      version: '120.0',
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        cveIds: ['CVE-2024-1', 'CVE-2024-2'],
        severity: 'critical',
      })
    );
  });

  it('writes only while the row is still marked with the catalog entry it was read with', async () => {
    queryOsvForPackage.mockResolvedValue({ cveIds: ['CVE-2024-1'], maxSeverity: 'critical' });

    await runCveEnrichmentBatch();

    // The catalog id comes from the row's marker, read with the row.
    expect(selectProjections[0]).toMatchObject({ catalogId: 'patches.curatedCatalogId' });
    // If the entry is deleted during the lookup, its delete clears the marker
    // (and the classification), so this update then matches nothing.
    expect(updateWhere).toHaveBeenCalledTimes(1);
    expect(updateWhere.mock.calls[0]![0]).toEqual({
      op: 'and',
      args: [
        { op: 'eq', left: 'patches.id', right: 'p1' },
        { op: 'eq', left: 'patches.curatedCatalogId', right: 'cat-1' },
      ],
    });
  });

  it('clears the previous version\'s CVEs when the tested version has none', async () => {
    mockRows[0] = { ...BASE_ROW, currentCveIds: ['CVE-2023-9'], currentSeverity: 'critical', defaultSeverity: 'moderate' };
    queryOsvForPackage.mockResolvedValue({ cveIds: [], maxSeverity: null });

    const summary = await runCveEnrichmentBatch();

    expect(summary).toEqual({ scanned: 1, updated: 1, errors: 0 });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ cveIds: null, severity: 'moderate' }));
  });

  it('sets severity from the curated default and the tested version\'s CVEs, not the previous severity', async () => {
    mockRows[0] = { ...BASE_ROW, currentCveIds: ['CVE-2023-9'], currentSeverity: 'critical', defaultSeverity: 'low' };
    queryOsvForPackage.mockResolvedValue({ cveIds: ['CVE-2024-5'], maxSeverity: 'moderate' });

    await runCveEnrichmentBatch();

    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ cveIds: ['CVE-2024-5'], severity: 'moderate' }));
  });

  it('keeps existing severity when OSV severity is lower', async () => {
    queryOsvForPackage.mockResolvedValue({
      cveIds: ['CVE-2024-3'],
      maxSeverity: 'low',
    });

    await runCveEnrichmentBatch();

    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        cveIds: ['CVE-2024-3'],
        severity: 'moderate',
      })
    );
  });

  it('does not update when no CVEs found', async () => {
    queryOsvForPackage.mockResolvedValue({ cveIds: [], maxSeverity: null });

    const summary = await runCveEnrichmentBatch();

    expect(summary).toEqual({ scanned: 1, updated: 0, errors: 0 });
    expect(updateSet).not.toHaveBeenCalled();
  });

  it('increments errors when OSV throws', async () => {
    queryOsvForPackage.mockRejectedValue(new Error('network down'));

    const summary = await runCveEnrichmentBatch();

    expect(summary).toEqual({ scanned: 1, updated: 0, errors: 1 });
    expect(updateSet).not.toHaveBeenCalled();
  });
});
