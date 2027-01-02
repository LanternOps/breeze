import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));

import { loadErrorFromThrown } from '../../components/shared/states/loadError';
import {
  fetchCveDevices,
  fetchDeviceSoftwareGroups,
  fetchDeviceVulnerabilities,
  fetchSoftwareGroupDetail,
  fetchSoftwareGroupDeviceFindings,
  fetchSoftwareGroups,
  fetchVulnerabilities,
  fetchVulnStats,
} from './vulnerabilities';

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const FILTERS = { search: '', severity: '', status: 'open', kevOnly: false, patchAvailable: false };

const LISTS: Array<[string, () => Promise<unknown>]> = [
  ['fetchVulnerabilities', () => fetchVulnerabilities()],
  ['fetchDeviceVulnerabilities', () => fetchDeviceVulnerabilities('d1')],
  ['fetchDeviceSoftwareGroups', () => fetchDeviceSoftwareGroups('d1')],
  ['fetchSoftwareGroups', () => fetchSoftwareGroups(FILTERS)],
  ['fetchSoftwareGroupDetail', () => fetchSoftwareGroupDetail('sw:x')],
  ['fetchSoftwareGroupDeviceFindings', () => fetchSoftwareGroupDeviceFindings('sw:x', 'd1')],
  ['fetchCveDevices', () => fetchCveDevices('CVE-2026-1')],
];

beforeEach(() => fetchWithAuth.mockReset());

describe('the reads of the vulnerabilities', () => {
  it.each([...LISTS, ['fetchVulnStats', () => fetchVulnStats()] as const])('%s: a refusal is told from a fault', async (_name, read) => {
    fetchWithAuth.mockResolvedValue(answer({ error: 'Forbidden' }, 403));
    const refusal = await read().catch((err: unknown) => err);
    expect(loadErrorFromThrown(refusal)).toEqual({ kind: 'forbidden', retryable: false, message: 'Forbidden' });
    fetchWithAuth.mockResolvedValue(answer({}, 500));
    const fault = await read().catch((err: unknown) => err);
    expect(loadErrorFromThrown(fault)).toMatchObject({ kind: 'error', retryable: true });
  });

  it.each(LISTS)('%s: an answer without its list is a failed read, not "none"', async (_name, read) => {
    fetchWithAuth.mockResolvedValue(answer({ message: 'ok' }));
    await expect(read()).rejects.toThrow('the answer has no list');
  });
});
