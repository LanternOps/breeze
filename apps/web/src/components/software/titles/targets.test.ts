import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

import { SOFTWARE_TITLE_BULK_MAX } from '@breeze/shared';
import {
  preflightSoftwareTitleTargets,
  resolveSoftwareTitleTargets,
  SoftwareTitleTargetsError,
} from './targets';
import { titleRowId, type SoftwareTitleQuery } from './types';

const ORG = '11111111-1111-4111-8111-111111111111';

function query(overrides: Partial<SoftwareTitleQuery> = {}): SoftwareTitleQuery {
  return {
    orgId: ORG,
    search: 'zo',
    policyStatus: ['no_policy'],
    sort: { by: 'deviceCount', order: 'desc' },
    limit: 50,
    offset: 100,
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function resolution(overrides: Record<string, unknown> = {}) {
  return {
    eligibleIds: [{ name: 'Zoom', vendor: 'Zoom Video' }],
    eligibleCount: 1,
    maxTargets: SOFTWARE_TITLE_BULK_MAX,
    overCap: false,
    blockReason: null,
    skipped: {},
    deviceReportedFields: [],
    ...overrides,
  };
}

const bodyOf = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body);

describe('software title "all matching" targets', () => {
  beforeEach(() => fetchMock.mockReset());

  it('preflight posts query and excluded keys', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: { body: string }) => {
      const { action } = JSON.parse(init?.body ?? '{}');
      return json(resolution({ eligibleCount: action === 'approve' ? 7 : 3 }));
    });
    const excluded = [titleRowId({ name: 'Slack', vendor: null })];
    const counts = await preflightSoftwareTitleTargets(query(), excluded, ['approve', 'deny', 'createPolicy']);

    // One request per bulk action the targets endpoint knows; others are left out.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      expect(call[0]).toBe('/software-inventory/query/targets');
      expect(call[1]).toMatchObject({ method: 'POST', orgIdOverride: ORG });
      const body = bodyOf(call);
      // The filter the list shows, without its page or sort.
      expect(body.query).toEqual({ orgId: ORG, search: 'zo', policyStatus: ['no_policy'] });
      expect(body.excluded).toEqual([{ name: 'Slack', vendor: null }]);
    }
    expect(fetchMock.mock.calls.map((c) => bodyOf(c).action)).toEqual(['approve', 'deny']);
    expect(counts).toEqual({
      approve: { eligible: 7, overCap: false, blockReason: null },
      deny: { eligible: 3, overCap: false, blockReason: null },
    });
  });

  it('preflight asks nothing without one organization', async () => {
    expect(await preflightSoftwareTitleTargets(query({ orgId: null }), [], ['approve'])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('overCap disables the action with the cap in the reason', async () => {
    fetchMock.mockResolvedValue(json(resolution({ eligibleIds: [], eligibleCount: 1204, overCap: true })));
    const counts = await preflightSoftwareTitleTargets(query(), [], ['approve']);
    expect(counts.approve).toEqual({ eligible: 1204, overCap: true, blockReason: null });

    // The bar's gate turns the count into the disabled reason with the cap.
    const { gateBulkAction } = await import('../../shared/list/BulkBar');
    const gate = gateBulkAction(
      { id: 'approve', label: 'Approve', appliesTo: () => true, maxTargets: SOFTWARE_TITLE_BULK_MAX, surfaces: ['bulk'], run: async () => {} },
      { mode: 'matching', selected: 1300, count: counts.approve },
    );
    expect(gate.reason).toBe('Approve takes up to 1,000; 1,204 are eligible. Narrow the filter.');
  });

  it('resolution returns the keys and the skipped counts the server read', async () => {
    fetchMock.mockResolvedValue(
      json(resolution({ eligibleCount: 1, skipped: { alreadyApplied: 4, excluded: 1 } })),
    );
    const r = await resolveSoftwareTitleTargets(query(), [titleRowId({ name: 'Slack', vendor: null })], 'clear');
    expect(bodyOf(fetchMock.mock.calls[0]).action).toBe('clear');
    expect(r.eligibleIds).toEqual([{ name: 'Zoom', vendor: 'Zoom Video' }]);
    expect(r.skipped).toEqual({ alreadyApplied: 4, excluded: 1 });
  });

  it('a refused or malformed answer throws with the server message', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Organization not found' }, 404));
    await expect(resolveSoftwareTitleTargets(query(), [], 'approve')).rejects.toMatchObject({
      name: 'SoftwareTitleTargetsError',
      message: 'Organization not found',
      status: 404,
    });
    fetchMock.mockResolvedValueOnce(json({ unexpected: true }));
    await expect(resolveSoftwareTitleTargets(query(), [], 'approve')).rejects.toBeInstanceOf(SoftwareTitleTargetsError);
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(resolveSoftwareTitleTargets(query(), [], 'approve')).rejects.toBeInstanceOf(SoftwareTitleTargetsError);
  });

  it('resolution without an organization is refused before any request', async () => {
    await expect(resolveSoftwareTitleTargets(query({ orgId: null }), [], 'approve')).rejects.toBeInstanceOf(
      SoftwareTitleTargetsError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
