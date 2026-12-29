/** The number the picker shows is the number a run started now would reach. Real hooks and texts; only the network is replaced. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DeploymentTargetConfig, FilterConditionGroup } from '@breeze/shared';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceTargetSelector, type DeviceTargetSelectorProps } from './DeviceTargetSelector';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../devices/DeviceGroupFormDialog', () => ({ DeviceGroupFormDialog: () => null }));

const ORG = 'org-1';
const FILTER: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
const fetchMock = vi.mocked(fetchWithAuth);
type Init = { method?: string; body?: string; skipOrgIdInjection?: boolean };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const page = (total: number, extra: object = {}) =>
  json({ data: [], page: { nextCursor: null, returned: 0, total, hasMore: false, observedAt: '', ...extra } });
const preview = (totalCount: number, extra: object = {}) => json({ data: { totalCount, devices: [], evaluatedAt: '', ...extra } });

let options: (url: URL) => Response | Promise<Response>;
let previews: (url: URL, body: Record<string, unknown>) => Response | Promise<Response>;
let groups: () => Response | Promise<Response>;

beforeEach(() => {
  options = () => page(4, { organizationCount: 1, partial: false });
  previews = () => preview(4, { organizationCount: 1, partial: false });
  groups = () => json({ data: [] });
  fetchMock.mockReset().mockImplementation(async (raw, init) => {
    const url = new URL(raw, 'http://x');
    if (url.pathname === '/devices/options') return options(url);
    if (url.pathname === '/filters/preview') return previews(url, JSON.parse(String(init?.body)));
    if (url.pathname === '/device-groups') return groups();
    return json({ data: [] });
  });
});

const calls = (path: string) => fetchMock.mock.calls
  .map(([url, init]) => ({ url: new URL(String(url), 'http://x'), init: (init ?? {}) as Init }))
  .filter(({ url }) => url.pathname === path);

function Harness({ initial = { type: 'all' } as DeploymentTargetConfig, ...props }: Partial<DeviceTargetSelectorProps> & { initial?: DeploymentTargetConfig }) {
  const [value, setValue] = useState(initial);
  return <DeviceTargetSelector executionTarget orgId={ORG} {...props} value={value} onChange={setValue} />;
}
const partnerWide = { orgId: undefined, groupOwnerScope: 'partner' as const };
const number = () => screen.findByTestId('target-count');

describe('a target of all organizations', () => {
  it('counts all devices of every organization, whatever organization the header shows, and names how many', async () => {
    options = () => page(412, { organizationCount: 9, partial: false });
    render(<Harness {...partnerWide} />);
    expect(await number()).toHaveTextContent(/^412 devices in 9 organizations$/);
    const [asked] = calls('/devices/options');
    expect(asked!.init.skipOrgIdInjection).toBe(true);
    expect(asked!.url.searchParams.get('owner')).toBe('partner');
  });

  it('previews a filter over every organization', async () => {
    previews = () => preview(1, { organizationCount: 1, partial: false });
    render(<Harness {...partnerWide} initial={{ type: 'filter', filter: FILTER }} />);
    expect(await number()).toHaveTextContent(/^1 device in 1 organization$/);
    const [asked] = calls('/filters/preview');
    expect(asked!.init.skipOrgIdInjection).toBe(true);
    expect(JSON.parse(asked!.init.body!)).toMatchObject({ owner: 'partner', forRun: true });
  });

  it.each([
    ['a user limited to organizations', { organizationCount: 2, partial: true }, 'At least 30 devices, in the organizations you can see'],
    ['a user limited to sites', { organizationCount: 1, partial: true }, 'At least 30 devices, in the organizations you can see'],
    ['an organization user', { organizationCount: 1, partial: true }, 'At least 30 devices, in the organizations you can see'],
    ['a partner user', { organizationCount: 2, partial: false }, '30 devices in 2 organizations'],
  ])('%s', async (_name, answer, text) => {
    options = () => page(30, answer);
    previews = () => preview(30, answer);
    const all = render(<Harness {...partnerWide} />);
    expect((await number()).textContent).toBe(text);
    all.unmount();
    render(<Harness {...partnerWide} initial={{ type: 'filter', filter: FILTER }} />);
    expect((await number()).textContent).toBe(text);
  });
});

describe('a target of one organization', () => {
  it.each([[false, '4 devices'], [true, 'At least 4 devices, in the sites you can see']])('only a part is seen: %s', async (partial, text) => {
    options = () => page(4, { organizationCount: 1, partial });
    render(<Harness />);
    expect((await number()).textContent).toBe(text);
    const [asked] = calls('/devices/options');
    expect(Object.fromEntries(asked!.url.searchParams)).toMatchObject({ orgId: ORG, owner: 'organization' });
  });

  it('gives no number while no organization is chosen, and asks for none', async () => {
    render(<Harness orgId={undefined} />);
    expect(await screen.findByTestId('target-count-no-organization')).toBeInTheDocument();
    expect(calls('/devices/options')).toHaveLength(0);
  });
});

describe('the number of all devices', () => {
  it('is not the number of the search typed under Select devices', async () => {
    options = (url) => page(url.searchParams.get('search') ? 1 : 40, { organizationCount: 1, partial: false });
    render(<Harness initial={{ type: 'devices', deviceIds: ['d-9'] }} />);
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'web' } });
    await waitFor(() => expect(calls('/devices/options').some(({ url }) => url.searchParams.get('search') === 'web')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'All Devices' }));
    expect((await number()).textContent).toBe('40 devices');
  });

  it.each<[string, Partial<DeviceTargetSelectorProps>, Record<string, string | null>]>([
    ['of a run leaves out quarantined devices, which take no command', {}, { status: null, excludeStatus: 'quarantined' }],
    ['of a run keeps a status the form asks for', { status: 'online' }, { status: 'online', excludeStatus: null }],
    ['of a run keeps a status the form leaves out', { excludeStatus: 'offline' }, { status: null, excludeStatus: 'offline' }],
    ['that is not run counts every status', { executionTarget: false }, { status: null, excludeStatus: null }],
  ])('of a target %s', async (_name, props, sent) => {
    render(<Harness {...props} />);
    await number();
    const { searchParams } = calls('/devices/options')[0]!.url;
    expect({ status: searchParams.get('status'), excludeStatus: searchParams.get('excludeStatus') }).toEqual(sent);
  });

  it('leaves the list of devices as it was for who comes back to it', async () => {
    options = () => json({ data: [{ id: 'd-1', hostname: 'PC-01', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }],
      page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '', organizationCount: 1, partial: false } });
    render(<Harness initial={{ type: 'devices', deviceIds: [] }} />);
    await screen.findByLabelText(/PC-01/);
    fireEvent.click(screen.getByRole('button', { name: 'All Devices' }));
    await number();
    fireEvent.click(screen.getByRole('button', { name: 'Select Devices' }));
    expect(await screen.findByLabelText(/PC-01/)).toBeInTheDocument();
  });

  it('is a placeholder while it is read, never 0', async () => {
    let answer!: (r: Response) => void;
    options = () => new Promise((resolve) => { answer = resolve; });
    render(<Harness />);
    expect(await screen.findByTestId('target-count-loading')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/(^|\D)0 devices/);
    await act(async () => answer(page(4, { organizationCount: 1, partial: false })));
    expect((await number()).textContent).toBe('4 devices');
  });

  it('says why it could not be read, with Retry, and does not hold the form back', async () => {
    const onReadFailedChange = vi.fn();
    options = () => json({ error: 'The database is busy' }, 503);
    render(<Harness onReadFailedChange={onReadFailedChange} />);
    expect(await screen.findByTestId('target-count-error')).toHaveTextContent('The database is busy');
    expect(document.body.textContent).not.toMatch(/(^|\D)0 devices/);
    expect(onReadFailedChange).not.toHaveBeenCalledWith(true);
    options = () => page(4, { organizationCount: 1, partial: false });
    fireEvent.click(screen.getByTestId('target-count-error-retry'));
    expect((await number()).textContent).toBe('4 devices');
  });

  it('is read again for another owner, and the old one is gone meanwhile', async () => {
    const { rerender } = render(<Harness />);
    expect((await number()).textContent).toBe('4 devices');
    options = () => page(412, { organizationCount: 9, partial: false });
    rerender(<Harness {...partnerWide} />);
    expect(screen.queryByTestId('target-count')).toBeNull();
    expect((await number()).textContent).toBe('412 devices in 9 organizations');
  });
});

describe('the number of a filter', () => {
  const filtered = { initial: { type: 'filter', filter: FILTER } as DeploymentTargetConfig };

  it('is asked as a run, which reaches no removed device', async () => {
    render(<Harness {...filtered} />);
    expect((await number()).textContent).toBe('4 devices');
    const [asked] = calls('/filters/preview');
    expect(asked!.url.searchParams.get('orgId')).toBe(ORG);
    expect(JSON.parse(asked!.init.body!)).toMatchObject({ owner: 'organization', forRun: true });
  });

  it('is gone as soon as the owner is another one', async () => {
    const { rerender } = render(<Harness {...filtered} />);
    await number();
    previews = () => preview(77, { organizationCount: 3, partial: false });
    rerender(<Harness {...filtered} {...partnerWide} />);
    expect(screen.queryByTestId('target-count')).toBeNull();
    expect((await number()).textContent).toBe('77 devices in 3 organizations');
  });

  it('is gone when reading it again fails; the reason and Retry are there', async () => {
    render(<Harness {...filtered} />);
    await number();
    previews = () => Promise.reject(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const retry = await screen.findByTestId('filter-preview-error-retry');
    expect(screen.queryByTestId('target-count')).toBeNull();
    previews = () => preview(4, { organizationCount: 1, partial: false });
    fireEvent.click(retry);
    expect((await number()).textContent).toBe('4 devices');
  });

  it.each([
    [['hostname'], /reaches no devices.*Hostname/],
    [[], /reaches no devices.*device group/],
  ])('says why a run refuses the rule (%s)', async (fields, text) => {
    previews = () => preview(0, { organizationCount: 0, partial: false, runRefused: { fields } });
    render(<Harness {...filtered} />);
    expect((await screen.findByTestId('target-count-refused')).textContent).toMatch(text);
    expect(screen.queryByText('No devices match the current filter criteria')).toBeNull(); // not the reason
  });
});

describe('an answer that comes late', () => {
  it.each<[string, DeploymentTargetConfig]>([
    ['all devices', { type: 'all' }],
    ['a filter', { type: 'filter', filter: FILTER }],
  ])('for the owner before is not shown for the new one: %s', async (_name, initial) => {
    const late: Array<(r: Response) => void> = [];
    const answer = (url: URL, ok: () => Response) =>
      url.searchParams.get('orgId') === ORG ? new Promise<Response>((resolve) => { late.push(resolve); }) : ok();
    options = (url) => answer(url, () => page(412, { organizationCount: 9, partial: false }));
    previews = (url) => answer(url, () => preview(412, { organizationCount: 9, partial: false }));
    const { rerender } = render(<Harness initial={initial} />);
    await waitFor(() => expect(late).toHaveLength(1));
    rerender(<Harness initial={initial} {...partnerWide} />);
    expect((await number()).textContent).toBe('412 devices in 9 organizations');
    await act(async () => late[0]!(initial.type === 'all'
      ? page(5, { organizationCount: 1, partial: false }) : preview(5, { organizationCount: 1, partial: false })));
    expect((await number()).textContent).toBe('412 devices in 9 organizations');
  });
});

describe('opening the picker', () => {
  it.each<[string, DeploymentTargetConfig, number, number]>([
    ['all devices', { type: 'all' }, 1, 0],
    ['a filter', { type: 'filter', filter: FILTER }, 0, 1],
    ['device groups', { type: 'groups', groupIds: [] }, 0, 0],
  ])('reads each number once: %s', async (_name, initial, optionReads, previewReads) => {
    render(<Harness initial={initial} />);
    await waitFor(() => expect(calls('/device-groups')).toHaveLength(1));
    if (initial.type !== 'groups') await number();
    expect([calls('/devices/options').length, calls('/filters/preview').length]).toEqual([optionReads, previewReads]);
  });
});

describe('the list of device groups', () => {
  const picked = { initial: { type: 'groups', groupIds: [] } as DeploymentTargetConfig };

  it('that could not be read is not "no groups": it says why, with Retry', async () => {
    groups = () => json({ error: 'The database is busy' }, 503);
    render(<Harness {...picked} />);
    expect(await screen.findByTestId('target-groups-error')).toHaveTextContent('The database is busy');
    expect(screen.queryByText('No device groups available')).toBeNull();
    groups = () => json({ data: [{ id: 'g-1', name: 'Front desk' }] });
    fireEvent.click(screen.getByTestId('target-groups-error-retry'));
    expect(await screen.findByTestId('group-checkbox-g-1')).toBeInTheDocument();
  });

  it('is a placeholder while it is read', async () => {
    let answer!: (r: Response) => void;
    groups = () => new Promise((resolve) => { answer = resolve; });
    render(<Harness {...picked} />);
    expect(await screen.findByTestId('target-groups-loading')).toBeInTheDocument();
    expect(screen.queryByText('No device groups available')).toBeNull();
    await act(async () => answer(json({ data: [] })));
    expect(await screen.findByText('No device groups available')).toBeInTheDocument();
  });
});
