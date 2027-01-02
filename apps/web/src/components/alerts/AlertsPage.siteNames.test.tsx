// "Device: Site" on the Alerts filter bar, with the real organization store (#14888).
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition } from '@breeze/shared';
import AlertsPage from './AlertsPage';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseAlertsHash } from './alertsHash';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const NORTH = 'aaaaaaaa-0000-4000-8000-000000000001';
const SOUTH = 'aaaaaaaa-0000-4000-8000-000000000002';
const SITES = [{ id: NORTH, orgId: 'org-1', name: 'North Office' }, { id: SOUTH, orgId: 'org-2', name: 'South Office' }];
const ORGS = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];
const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const siteBody = (sites: unknown[]) => json({ data: sites, pagination: { page: 1, limit: 100, total: sites.length } });
const siteReads = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/orgs/sites?')).length;
let answerSites: () => Response | Promise<Response>;

const DEVICE = '9a8b7c6d-1111-4222-8333-444455556666';
const option = { id: DEVICE, hostname: 'web-01', displayName: null, osType: 'linux', status: 'online', siteId: SOUTH, siteName: 'South Office' };
const linkTo = (condition: FilterCondition) => `#filters=${encodeListFilter({ operator: 'AND', conditions: [condition] })}`;
const AT_NORTH = linkTo({ field: 'device.siteId', operator: 'equals', value: NORTH });

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  // The store's own sites are empty, as after a page load.
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: ORGS, sites: [], error: null } as never);
  answerSites = () => siteBody(useOrgStore.getState().currentOrgId ? SITES.filter((s) => s.orgId === useOrgStore.getState().currentOrgId) : SITES);
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/orgs/sites?')) return answerSites();
    if (url.startsWith('/devices/options')) return json({ data: [option], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
    if (url.startsWith('/alerts?')) return json({ data: [{ id: 'a1', title: 'Disk full', message: 'm', severity: 'high', status: 'active', deviceId: DEVICE, triggeredAt: '2026-08-24T16:00:00Z' }], pagination: { total: 1 } });
    return json({ data: [] });
  });
});

const chip = () => screen.getByTestId('alert-filter-chip-device.siteId');
const everyOrg = () => useOrgStore.setState({ currentOrgId: null, allOrgs: true });
async function openEditor() {
  render(<AlertsPage />);
  fireEvent.click(await screen.findByTestId('alert-filter-chip-device.siteId'));
  return within(await screen.findByRole('dialog'));
}

describe('Device: Site on the Alerts filter bar', () => {
  it('names the site and offers those of the one organization', async () => {
    window.location.hash = AT_NORTH;
    const editor = await openEditor();
    expect(await editor.findByTestId(`filter-site-picker-option-${NORTH}`)).toHaveTextContent('North Office');
    expect(editor.queryByTestId(`filter-site-picker-option-${SOUTH}`)).toBeNull();
    expect(chip()).toHaveTextContent('North Office');
    expect(chip()).not.toHaveTextContent('Acme');
    expect(chip()).not.toHaveTextContent(NORTH.slice(0, 8));
  });

  it('in all organizations a site says its organization, in the picker and on the chip', async () => {
    everyOrg();
    window.location.hash = AT_NORTH;
    const editor = await openEditor();
    expect(await editor.findByTestId(`filter-site-picker-option-${NORTH}`)).toHaveTextContent('North Office (Acme)');
    expect(editor.getByTestId(`filter-site-picker-option-${SOUTH}`)).toHaveTextContent('South Office (Globex)');
    expect(chip()).toHaveTextContent('North Office (Acme)');
  });

  it('takes typed text until the sites are there', async () => {
    let answer!: (r: Response) => void;
    answerSites = () => new Promise((resolve) => { answer = resolve; });
    window.location.hash = AT_NORTH;
    const editor = await openEditor();
    expect(editor.queryByTestId('filter-site-picker')).toBeNull();
    expect(editor.getByRole('textbox')).toHaveValue(NORTH);
    await act(async () => answer(siteBody(SITES.slice(0, 1))));
    expect(await editor.findByTestId(`filter-site-picker-option-${NORTH}`)).toBeInTheDocument();
  });

  it('takes typed text after a failed read, and offers to read again', async () => {
    const working = answerSites;
    answerSites = () => json({ error: 'x' }, 500);
    window.location.hash = AT_NORTH;
    const editor = await openEditor();
    const failed = await editor.findByTestId('alert-sites-failed');
    expect(editor.getByRole('textbox')).toHaveValue(NORTH);
    answerSites = working;
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await editor.findByTestId(`filter-site-picker-option-${NORTH}`)).toBeInTheDocument();
    expect(editor.queryByTestId('alert-sites-failed')).toBeNull();
  });

  it('text typed before the sites were there does not go out beside a site chosen then', async () => {
    let answer!: (r: Response) => void;
    answerSites = () => new Promise((resolve) => { answer = resolve; });
    window.location.hash = linkTo({ field: 'device.siteId', operator: 'in', value: ['Nor'] });
    const editor = await openEditor();
    await act(async () => answer(siteBody(SITES.slice(0, 1))));
    fireEvent.click(await editor.findByTestId(`filter-site-picker-option-${NORTH}`));
    fireEvent.click(editor.getByRole('button', { name: 'Apply' }));
    expect(parseAlertsHash(window.location.hash).filter!.conditions).toEqual([{ field: 'device.siteId', operator: 'in', value: [NORTH] }]);
  });

  it('what is being typed stays in its box when the read fails', async () => {
    let answer!: (r: Response) => void;
    answerSites = () => new Promise((resolve) => { answer = resolve; });
    window.location.hash = AT_NORTH;
    const editor = await openEditor();
    const box = editor.getByRole('textbox');
    await act(async () => answer(json({ error: 'x' }, 500)));
    await editor.findByTestId('alert-sites-failed');
    expect(editor.getByRole('textbox')).toBe(box);
  });

  it('reads them again for another organization, and an answer for the one before never lands', async () => {
    const answers: Array<(r: Response) => void> = [];
    answerSites = () => new Promise((resolve) => { answers.push(resolve); });
    render(<AlertsPage />);
    await waitFor(() => expect(siteReads()).toBe(1));
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    await waitFor(() => expect(siteReads()).toBe(2));
    await act(async () => answers[1]!(siteBody(SITES.slice(1))));
    await act(async () => answers[0]!(siteBody(SITES.slice(0, 1))));
    fireEvent.click(await screen.findByTestId('alert-filter-add'));
    fireEvent.click(await screen.findByTestId('alert-filter-field-device.siteId'));
    expect(await screen.findByTestId(`filter-site-picker-option-${SOUTH}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`filter-site-picker-option-${NORTH}`)).toBeNull();
  });
});

describe('the device picker', () => {
  const pick = async () => {
    render(<AlertsPage />);
    await screen.findByText('Disk full');
    fireEvent.click(screen.getByTestId('alert-filter-add'));
    fireEvent.click(await screen.findByTestId('alert-filter-field-deviceId'));
    return screen.findByTestId(`device-condition-picker-option-${DEVICE}`);
  };

  it('names the organization of each device when all organizations are in view', async () => {
    everyOrg();
    const row = (await pick()).closest('label')!;
    await waitFor(() => expect(row).toHaveTextContent('web-01Globex'));
  });

  it('does not when one is', async () => {
    const row = (await pick()).closest('label')!;
    expect(row).toHaveTextContent(/^web-01$/);
  });

  it('says so when the organizations cannot be named, and reads them again', async () => {
    const working = answerSites;
    answerSites = () => json({ error: 'x' }, 500);
    everyOrg();
    const row = (await pick()).closest('label')!;
    const failed = await screen.findByTestId('alert-sites-failed');
    answerSites = working;
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(row).toHaveTextContent('web-01Globex'));
  });

  it('the chip of a device names its organization too', async () => {
    everyOrg();
    window.location.hash = linkTo({ field: 'deviceId', operator: 'equals', value: DEVICE });
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByTestId('alert-filter-chip-deviceId')).toHaveTextContent('web-01 (Globex)'));
  });
});
