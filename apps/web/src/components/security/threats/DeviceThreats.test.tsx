import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FindingRow } from '@breeze/shared';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { encodeListFilter } from '../../shared/list/listFilterCodec';
import { _forgetSentActionsForTests } from './findingActions';
import { filterOf } from './findingFilters';
import { EXAMPLE_DEVICE, EXAMPLE_ORG, exampleAnswer, exampleRow } from './threatsTestKit';

const flags = vi.hoisted(() => ({ edr: true }));
vi.mock('@/lib/featureFlags', async (orig) => ({
  ...(await orig<typeof import('@/lib/featureFlags')>()),
  get ENABLE_EDR_INTEGRATIONS() { return flags.edr; },
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn(async () => undefined) }));

interface Sent { method: string; url: URL; org: string | undefined; body: unknown }
const sent: Sent[] = [];
const server = { findings: (): unknown => null, device: (): unknown => null };
const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: async (path: string, init: { method?: string; body?: string; orgIdOverride?: string; beforeSend?(): void; onAnswer?(status: number): void } = {}) => {
    const url = new URL(path, 'http://x');
    sent.push({ method: init.method ?? 'GET', url, org: init.orgIdOverride, body: init.body && JSON.parse(init.body) });
    if (url.pathname === '/security/findings') return server.findings();
    if (url.pathname === '/devices/options') return server.device();
    init.beforeSend?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    init.onAnswer?.(200);
    return answer(200, { data: { id: url.pathname.split('/')[3] } });
  },
}));

import { DeviceThreats, type DeviceThreatsProps } from './DeviceThreats';

const OTHER_ORG = { id: '0a000000-0000-4000-8000-000000000002', name: 'Second Org' };
const OTHER_DEVICE = '0d000000-0000-4000-8000-000000000009';
const BREEZE = exampleRow('breeze');
const S1 = exampleRow('s1');

const answers = (rows: FindingRow[]) => { server.findings = () => answer(200, exampleAnswer(rows)); };
const signIn = (permissions: string[], preferences?: unknown) => useAuthStore.setState({
  user: { id: 'u1', preferences, permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })) } as never,
  preferencesUnread: false,
} as never);
const standOn = (org: { id: string } | null) =>
  useOrgStore.setState({ currentOrgId: org?.id ?? null, allOrgs: org === null, error: null, organizationsLoaded: true, organizations: [EXAMPLE_ORG, OTHER_ORG] } as never);
const show = (over: Partial<DeviceThreatsProps> = {}) => render(<DeviceThreats deviceId={EXAMPLE_DEVICE.id} orgId={EXAMPLE_ORG.id} {...over} />);
const reads = () => sent.filter(({ url }) => url.pathname === '/security/findings');
const posts = () => sent.filter(({ method }) => method === 'POST');
const table = () => within(screen.getByTestId('device-findings-table'));
const loaded = () => waitFor(() => expect(table().getByText(BREEZE.title)).toBeInTheDocument());
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const listHash = (filter: Parameters<typeof filterOf>[0]) => `#security&findings.filters=${encodeURIComponent(encodeListFilter(filterOf(filter))!)}`;
const chip = () => screen.getByTestId('device-findings-filter-preset');
const menuOf = (row: FindingRow) => table().queryByRole('button', { name: `Actions for ${row.title}` });

beforeEach(() => {
  sent.length = 0;
  flags.edr = true;
  window.history.replaceState(null, '', `/devices/${EXAMPLE_DEVICE.id}#security`);
  localStorage.clear();
  signIn(['*:*']);
  standOn(EXAMPLE_ORG);
  answers([BREEZE, S1]);
  server.device = () => answer(200, { data: [{ id: EXAMPLE_DEVICE.id, hostname: 'pc-01', displayName: 'Front desk' }], page: { limit: 1, hasMore: false, total: 1, nextCursor: null } });
});
afterEach(() => {
  cleanup();
  _forgetSentActionsForTests();
  useAuthStore.setState({ user: null } as never);
});

describe('which device the request names', () => {
  it.each([
    { name: 'its own organization', org: EXAMPLE_ORG },
    { name: 'another organization', org: OTHER_ORG },
    { name: 'all organizations', org: null },
  ])('this device and its organization, while the header stands on $name', async ({ org }) => {
    standOn(org);
    show();
    await loaded();
    expect(reads()).toHaveLength(1);
    expect(Object.fromEntries(reads()[0]!.url.searchParams)).toMatchObject({ deviceId: EXAMPLE_DEVICE.id, orgId: EXAMPLE_ORG.id });
    expect(reads()[0]!.org).toBe(EXAMPLE_ORG.id);
  });

  it('a link that names another device gets no rows of it: nothing is asked for', async () => {
    window.location.hash = listHash({ deviceId: OTHER_DEVICE });
    show();
    await settle();
    expect(reads()).toEqual([]);
    expect(screen.queryByText(BREEZE.title)).toBeNull();
  });

  it('a filter of the list narrows the threats of this device', async () => {
    window.location.hash = listHash({ severity: ['critical'] });
    show();
    await loaded();
    expect(Object.fromEntries(reads()[0]!.url.searchParams)).toMatchObject({ severity: 'critical', deviceId: EXAMPLE_DEVICE.id, orgId: EXAMPLE_ORG.id });
  });

  it('stored columns, order and page size change how it looks, not whose threats it has', async () => {
    signIn(['*:*'], { lists: { 'device-threats': { columns: ['threat', 'organization', 'site'], sort: { key: 'detectedAt', dir: 'asc' }, pageSize: 25 } } });
    show();
    await loaded();
    expect(Object.fromEntries(reads().at(-1)!.url.searchParams)).toMatchObject({ sort: 'detectedAt', limit: '25', deviceId: EXAMPLE_DEVICE.id, orgId: EXAMPLE_ORG.id });
  });
});

describe('what it says about the device', () => {
  it('a chip that cannot be taken away names it', async () => {
    show();
    await loaded();
    await waitFor(() => expect(chip()).toHaveTextContent('Front desk'));
    expect(within(chip()).queryByRole('button')).toBeNull();
  });

  it('without its name the chip says "This device", and the list is there', async () => {
    server.device = () => answer(500, {});
    show();
    await loaded();
    expect(chip()).toHaveTextContent('This device');
  });
});

describe('the actions', () => {
  const quarantine = async (row: FindingRow) => {
    fireEvent.click(menuOf(row)!);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Quarantine' }));
    fireEvent.click(await screen.findByTestId('threat-action-confirm'));
  };

  it('a Breeze threat: the command names the organization of the device, the list is read again and the tab is told once', async () => {
    standOn(OTHER_ORG);
    const onActionSent = vi.fn();
    show({ onActionSent });
    await loaded();
    await quarantine(BREEZE);
    await waitFor(() => expect(reads()).toHaveLength(2));
    expect(posts().map(({ url, org }) => [url.pathname, org])).toEqual([[`/security/threats/${BREEZE.id}/quarantine`, EXAMPLE_ORG.id]]);
    await settle();
    expect(onActionSent).toHaveBeenCalledTimes(1);
    expect(table().getByTestId(`finding-state-${BREEZE.key}`)).toHaveTextContent('Quarantine sent');
  });

  it('a SentinelOne threat: the same', async () => {
    standOn(null);
    const onActionSent = vi.fn();
    show({ onActionSent });
    await loaded();
    await quarantine(S1);
    await waitFor(() => expect(onActionSent).toHaveBeenCalledTimes(1));
    expect(posts()).toMatchObject([{ body: { orgId: EXAMPLE_ORG.id, action: 'quarantine', threatIds: [S1.id] } }]);
  });

  it('a question that is not confirmed sends nothing and tells nobody', async () => {
    const onActionSent = vi.fn();
    show({ onActionSent });
    await loaded();
    fireEvent.click(menuOf(BREEZE)!);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Quarantine' }));
    await screen.findByTestId('threat-action-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(posts()).toEqual([]);
    expect(onActionSent).not.toHaveBeenCalled();
  });

  it('with the EDR switch off a SentinelOne threat is listed without actions', async () => {
    flags.edr = false;
    show();
    await loaded();
    expect(table().getByText(S1.title)).toBeInTheDocument();
    expect(menuOf(S1)).toBeNull();
    expect(menuOf(BREEZE)).not.toBeNull();
  });

  it('without devices:execute there is none, and nothing to tick', async () => {
    signIn(['devices:read']);
    show();
    await loaded();
    expect(menuOf(BREEZE)).toBeNull();
    expect(menuOf(S1)).toBeNull();
    expect(table().queryByRole('checkbox')).toBeNull();
  });
});

it('asked for the newest threats, it reads again with the filter and the order of the address', async () => {
  window.location.hash = listHash({ severity: ['critical'] }) + '&findings.sort=detectedAt.asc';
  const { rerender } = show({ refreshes: 0 });
  await loaded();
  rerender(<DeviceThreats deviceId={EXAMPLE_DEVICE.id} orgId={EXAMPLE_ORG.id} refreshes={1} />);
  await waitFor(() => expect(reads()).toHaveLength(2));
  expect(reads()[1]!.url.search).toBe(reads()[0]!.url.search);
  expect(sent.filter(({ url }) => url.pathname === '/devices/options')).toHaveLength(1);
});
