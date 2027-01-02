import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));

import { fetchS1Threats, fetchHuntressIncidents, sendS1ThreatActions } from './edr';

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

beforeEach(() => fetchWithAuth.mockReset());

describe('fetchS1Threats', () => {
  it('passes filters and returns { rows, total } from the pagination shape', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: [{ id: 't1' }], pagination: { total: 5, limit: 100, offset: 0 } }));
    const { rows, total } = await fetchS1Threats({ orgId: 'org-1', deviceId: 'dev-1' });
    expect(rows).toEqual([{ id: 't1' }]);
    expect(total).toBe(5);
    const url = fetchWithAuth.mock.calls[0][0] as string;
    expect(url).toContain('/s1/threats');
    expect(url).toContain('orgId=org-1');
    expect(url).toContain('deviceId=dev-1');
  });
});

describe('fetchHuntressIncidents', () => {
  it('reads { rows, total } from the Huntress flat shape and omits empty filters', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: [{ id: 'i1' }], total: 3, limit: 100, offset: 0 }));
    const { rows, total } = await fetchHuntressIncidents({ severity: 'high' });
    expect(rows).toEqual([{ id: 'i1' }]);
    expect(total).toBe(3);
    const url = fetchWithAuth.mock.calls[0][0] as string;
    expect(url).toContain('/huntress/incidents');
    expect(url).toContain('severity=high');
    expect(url).not.toContain('orgId=');
  });
});

it('an answer without a list is a failed read, not "no threats"', async () => {
  fetchWithAuth.mockResolvedValue(ok({}));
  await expect(fetchS1Threats()).rejects.toThrow('no list');
  await expect(fetchHuntressIncidents()).rejects.toThrow('no list');
});

describe('sendS1ThreatActions', () => {
  const options = { errorFallback: 'failed', suppressErrorToast: () => true };

  it('sends all ids in one request for the organization, and gives back what was not matched', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: { unmatchedThreatIds: ['t2'] }, warnings: ['w', '', 3] }));
    expect(await sendS1ThreatActions('org-1', ['t1', 't2'], 'rollback', options)).toEqual({ unmatched: ['t2'], warnings: ['w'] });
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    const [path, init] = fetchWithAuth.mock.calls[0]!;
    expect(path).toBe('/s1/threat-action');
    expect(init).toMatchObject({ method: 'POST', orgIdOverride: 'org-1' });
    expect(JSON.parse(init.body)).toEqual({ orgId: 'org-1', action: 'rollback', threatIds: ['t1', 't2'] });
  });

  it('says when the answer does not tell what was matched', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: {} }));
    expect(await sendS1ThreatActions('org-1', ['t1'], 'kill', options)).toEqual({ unmatched: null, warnings: [] });
  });

  it('passes on what the caller listens to', async () => {
    fetchWithAuth.mockResolvedValue(ok({ data: { unmatchedThreatIds: [] } }));
    const listen = { beforeSend: vi.fn(), onAnswer: vi.fn() };
    await sendS1ThreatActions('org-1', ['t1'], 'kill', { ...options, ...listen });
    expect(fetchWithAuth.mock.calls[0]![1]).toMatchObject(listen);
  });
});
