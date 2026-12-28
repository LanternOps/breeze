import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '@/stores/auth';
import { readDeviceOwner } from './scheduleOwner';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const query = (url: string) => new URL(url, 'https://x.test').searchParams;

/** An API whose devices belong to `orgs`; the answers hold only what the asked organization has. */
function serve(orgs: Record<string, string>) {
  fetchMock.mockImplementation(async (url: string) => {
    if (!url.startsWith('/devices/options?')) {
      const id = url.slice('/devices/'.length);
      return orgs[id] ? answer({ id, orgId: orgs[id], siteId: 'site-1', hostname: `host-${id}` }) : answer({ error: 'Device not found' }, 404);
    }
    const ids = query(url).get('includeIds')!.split(',');
    const org = query(url).get('orgId');
    // `limit=1` brings a device nobody asked for.
    const rows = [{ id: 'other', hostname: 'other', displayName: null, siteId: 'site-9' }];
    for (const id of ids) if (orgs[id] === org) rows.push({ id, hostname: `host-${id}`, displayName: null, siteId: 'site-1' });
    return answer({ data: rows });
  });
}
const optionCalls = () => fetchMock.mock.calls.map(([url]) => url).filter((url) => url.startsWith('/devices/options?'));

beforeEach(() => {
  fetchMock.mockReset();
});

describe('readDeviceOwner', () => {
  it('asks nothing when every organization is known', async () => {
    const devices = [{ id: 'd1', name: 'A', orgId: 'org-a' }, { id: 'd2', name: 'B', orgId: 'org-a' }];
    expect(await readDeviceOwner(devices)).toEqual({ status: 'ok', devices });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks nothing when the known ones already differ', async () => {
    expect(await readDeviceOwner([{ id: 'd1', name: 'A', orgId: 'org-a' }, { id: 'd2', name: 'B', orgId: 'org-b' }, { id: 'd3', name: '' }]))
      .toEqual({ status: 'several' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks the unknown ones against a known organization, and takes their site and name', async () => {
    serve({ d1: 'org-a', d2: 'org-a' });
    expect(await readDeviceOwner([{ id: 'd1', name: 'A', orgId: 'org-a', siteId: 'site-1' }, { id: 'd2', name: 'd2', orgId: '' }])).toEqual({
      status: 'ok',
      devices: [
        { id: 'd1', name: 'A', orgId: 'org-a', siteId: 'site-1' },
        { id: 'd2', name: 'host-d2', orgId: 'org-a', siteId: 'site-1' },
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const asked = query(fetchMock.mock.calls[0]![0]);
    expect(Object.fromEntries(asked)).toEqual({ orgId: 'org-a', limit: '1', includeIds: 'd2' });
  });

  it('reads the first device when no organization is known, whatever the header shows', async () => {
    serve({ d1: 'org-b', d2: 'org-b' });
    const read = await readDeviceOwner([{ id: 'd1', name: 'A' }, { id: 'd2', name: 'B' }]);
    expect(read).toEqual({ status: 'ok', devices: [
      { id: 'd1', name: 'A', orgId: 'org-b', siteId: 'site-1' }, { id: 'd2', name: 'B', orgId: 'org-b', siteId: 'site-1' },
    ] });
    expect(fetchMock.mock.calls[0]).toEqual(['/devices/d1', { skipOrgIdInjection: true }]);
    expect(query(fetchMock.mock.calls[1]![0]).get('orgId')).toBe('org-b');
    // The first one too: it can have been removed since a page named it.
    expect(query(fetchMock.mock.calls[1]![0]).get('includeIds')).toBe('d1,d2');
    expect(fetchMock.mock.calls[1]![1]).toEqual({ skipOrgIdInjection: true });
  });

  it('200 devices take two requests', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `d${i}`);
    serve(Object.fromEntries(ids.map((id) => [id, 'org-a'])));
    const read = await readDeviceOwner(ids.map((id, i) => ({ id, name: id, ...(i === 0 ? { orgId: 'org-a' } : {}) })));
    expect(read.status === 'ok' && read.devices.every((device) => device.orgId === 'org-a')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(optionCalls().map((url) => query(url).get('includeIds')!.split(',').length)).toEqual([100, 99]);
  });

  it.each([[100, [100]], [101, [100, 1]]])('%i devices that no page showed: portions of %j', async (count, portions) => {
    const ids = Array.from({ length: count }, (_, i) => `d${i}`);
    serve(Object.fromEntries(ids.map((id) => [id, 'org-a'])));
    const read = await readDeviceOwner(ids.map((id) => ({ id, name: id })));
    expect(read.status === 'ok' && read.devices).toHaveLength(count);
    expect(optionCalls().map((url) => query(url).get('includeIds')!.split(',').length)).toEqual(portions);
    expect(new Set(optionCalls().flatMap((url) => query(url).get('includeIds')!.split(','))).size).toBe(count);
  });

  it('a missing id means that a device is not available here, also in a later portion', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `d${i}`);
    serve({ ...Object.fromEntries(ids.map((id) => [id, 'org-a'])), d149: 'org-b' });
    expect(await readDeviceOwner(ids.map((id) => ({ id, name: id })))).toEqual({ status: 'unavailable' });
  });

  it.each<[string, () => void]>([
    ['deleted', () => fetchMock.mockResolvedValue(answer({ error: 'Device not found' }, 404))],
    ['at a site without access', () => fetchMock.mockResolvedValue(answer({ error: 'Access to this site denied' }, 403))],
    // GET /devices/:id still answers for it; the list of devices leaves it out.
    ['removed', () => fetchMock.mockResolvedValueOnce(answer({ id: 'd1', orgId: 'org-a', status: 'decommissioned' }))
      .mockResolvedValue(answer({ data: [{ id: 'd2', hostname: 'B', displayName: null, siteId: 's' }] }))],
  ])('the first device gives the same result as any other one when it is %s', async (_name, arrange) => {
    arrange();
    expect(await readDeviceOwner([{ id: 'd1', name: 'A' }, { id: 'd2', name: 'B' }])).toEqual({ status: 'unavailable' });
  });

  it.each<[string, () => void]>([
    ['the first read fails', () => fetchMock.mockResolvedValue(answer({ error: 'no' }, 500))],
    ['the first device comes without an organization', () => fetchMock.mockResolvedValue(answer({ id: 'd1' }))],
    ['the network is gone', () => fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))],
    ['the second read is refused', () => fetchMock.mockResolvedValueOnce(answer({ orgId: 'org-a' })).mockResolvedValue(answer({}, 500))],
    ['the second answer has no list', () => fetchMock.mockResolvedValueOnce(answer({ orgId: 'org-a' })).mockResolvedValue(answer({}))],
  ])('a failed read says nothing about the devices: %s', async (_name, arrange) => {
    arrange();
    expect(await readDeviceOwner([{ id: 'd1', name: 'A' }, { id: 'd2', name: 'B' }])).toEqual({ status: 'failed' });
  });

  it('one failed portion is a failed read, also when another one misses a device', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `d${i}`);
    fetchMock.mockResolvedValueOnce(answer({ data: [] })).mockResolvedValueOnce(answer({}, 500));
    const read = await readDeviceOwner([{ id: 'known', name: 'K', orgId: 'org-a' }, ...ids.map((id) => ({ id, name: id }))]);
    expect(read).toEqual({ status: 'failed' });
  });
});
