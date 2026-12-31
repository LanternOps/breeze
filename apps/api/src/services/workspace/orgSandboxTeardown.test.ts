import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeMock, destroyMock, captureExceptionMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  destroyMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: { execute: (...args: unknown[]) => executeMock(...(args as [])) },
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
  runOutsideDbContext: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('./sandboxBackend', () => ({
  getSandboxBackendByName: () => ({ destroy: (...args: unknown[]) => destroyMock(...(args as [])) }),
}));
vi.mock('../sentry', () => ({ captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])) }));

import { countOrgSandboxesPendingDestroy, destroyOrgLiveSandboxes } from './orgSandboxTeardown';

const ORG = '11111111-1111-4111-8111-111111111111';

function sqlText(q: unknown): string {
  return ((q as { queryChunks?: unknown[] }).queryChunks ?? [])
    .map((c) => (c && typeof c === 'object' && Array.isArray((c as { value?: unknown }).value)
      ? (c as { value: string[] }).value.join('') : '?'))
    .join('');
}

describe('destroyOrgLiveSandboxes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('destroys every live sandbox of the org and marks its row destroyed', async () => {
    executeMock
      .mockResolvedValueOnce([
        { id: 'w1', backend: 'fake', provider_ref: 'sbx-1', region: 'us' },
        { id: 'w2', backend: 'fake', provider_ref: 'sbx-2', region: 'us' },
      ])
      .mockResolvedValue([]);
    destroyMock.mockResolvedValue(null);

    const result = await destroyOrgLiveSandboxes(ORG);

    expect(result).toEqual({ destroyed: 2, failed: 0 });
    expect(destroyMock).toHaveBeenCalledTimes(2);
    expect(destroyMock.mock.calls.map((c) => (c[0] as { providerRef: string }).providerRef)).toEqual(['sbx-1', 'sbx-2']);
    const select = sqlText(executeMock.mock.calls[0]![0]);
    expect(select).toMatch(/FROM ai_run_workspaces/);
    expect(select).toMatch(/status <> 'destroyed'/);
    // One update per destroyed sandbox.
    expect(executeMock.mock.calls.slice(1).map((c) => sqlText(c[0]))).toEqual([
      expect.stringMatching(/UPDATE ai_run_workspaces/),
      expect.stringMatching(/UPDATE ai_run_workspaces/),
    ]);
  });

  it('reports a failed destroy and carries on with the rest', async () => {
    executeMock
      .mockResolvedValueOnce([
        { id: 'w1', backend: 'fake', provider_ref: 'sbx-1', region: 'us' },
        { id: 'w2', backend: 'fake', provider_ref: 'sbx-2', region: 'us' },
      ])
      .mockResolvedValue([]);
    destroyMock.mockRejectedValueOnce(new Error('vendor down')).mockResolvedValueOnce(null);

    const result = await destroyOrgLiveSandboxes(ORG);

    expect(result).toEqual({ destroyed: 1, failed: 1 });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('passes the workspace\'s creation time and keeps the usage the destroy reports', async () => {
    const created = '2026-11-30T10:00:00.000Z';
    executeMock
      .mockResolvedValueOnce([{ id: 'w1', backend: 'fake', provider_ref: 'sbx-1', region: 'us', created_at: created }])
      .mockResolvedValue([]);
    destroyMock.mockResolvedValueOnce({ cpuMs: 1234, wallMs: 5678, memAllocatedMb: 2048 });

    await destroyOrgLiveSandboxes(ORG);

    expect((destroyMock.mock.calls[0]![0] as { createdAt: Date }).createdAt.toISOString()).toBe(created);
    const update = executeMock.mock.calls[1]![0];
    expect(sqlText(update)).toMatch(/cpu_ms = \?/);
    expect(sqlText(update)).toMatch(/compute_cents = \?/);
    const params = (update as { queryChunks: unknown[] }).queryChunks.filter((c) => typeof c !== 'object' || c === null);
    expect(params).toEqual(expect.arrayContaining([1234, 5678, 2048]));
  });

  it('keeps a failed sandbox\'s row for retry: marked destroy_failed, back-off clock started, the attempt not counted toward the cleanup ceiling', async () => {
    executeMock
      .mockResolvedValueOnce([{ id: 'w1', backend: 'fake', provider_ref: 'sbx-1', region: 'us', created_at: new Date() }])
      .mockResolvedValue([]);
    destroyMock.mockRejectedValueOnce(new Error('vendor down'));

    expect(await destroyOrgLiveSandboxes(ORG)).toEqual({ destroyed: 0, failed: 1 });

    const update = sqlText(executeMock.mock.calls[1]![0]);
    expect(update).toMatch(/status = 'destroy_failed'/);
    expect(update).not.toMatch(/destroy_attempts/);
    expect(update).toMatch(/destroying_since = now\(\)/);
  });

  it('selects only the given organization\'s rows', async () => {
    executeMock.mockResolvedValueOnce([]);
    await destroyOrgLiveSandboxes(ORG);
    const select = executeMock.mock.calls[0]![0] as { queryChunks: unknown[] };
    expect(sqlText(select)).toMatch(/WHERE org_id = \?::uuid/);
    expect(select.queryChunks).toContain(ORG);
  });

  it('leaves a sandbox still being created alone: its row holds only a placeholder ref', async () => {
    executeMock.mockResolvedValueOnce([]);
    await destroyOrgLiveSandboxes(ORG);
    expect(sqlText(executeMock.mock.calls[0]![0])).toMatch(/AND status <> 'creating'/);
  });

  it('a sandbox still being created stays pending, so the erasure stops before deleting its row', async () => {
    executeMock.mockResolvedValueOnce([{ n: 1 }]);
    expect(await countOrgSandboxesPendingDestroy(ORG)).toBe(1);
    expect(sqlText(executeMock.mock.calls[0]![0])).not.toMatch(/creating/);
  });

  it('marks a row destroyed only while it still has the status and provider ref that were destroyed', async () => {
    executeMock
      .mockResolvedValueOnce([{ id: 'w1', backend: 'fake', provider_ref: 'sbx-1', region: 'us', status: 'ready', created_at: new Date() }])
      .mockResolvedValue([]);
    destroyMock.mockResolvedValueOnce(null);

    await destroyOrgLiveSandboxes(ORG);

    const select = sqlText(executeMock.mock.calls[0]![0]);
    expect(select).toMatch(/SELECT id, backend, provider_ref, region, status, created_at/);
    const update = executeMock.mock.calls[1]![0] as { queryChunks: unknown[] };
    expect(sqlText(update)).toMatch(/WHERE id = \?::uuid\s+AND status = \?\s+AND provider_ref = \?/);
    expect(update.queryChunks).toEqual(expect.arrayContaining(['w1', 'ready', 'sbx-1']));
  });

  it('does nothing when the org has no live sandbox', async () => {
    executeMock.mockResolvedValueOnce([]);
    expect(await destroyOrgLiveSandboxes(ORG)).toEqual({ destroyed: 0, failed: 0 });
    expect(destroyMock).not.toHaveBeenCalled();
  });
});
