import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import DeviceBootPerformanceTab from './DeviceBootPerformanceTab';
import DeviceChangeHistoryTab from './DeviceChangeHistoryTab';
import DeviceEffectiveConfigTab from './DeviceEffectiveConfigTab';
import DeviceIpHistoryTab from './DeviceIpHistoryTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/authScope', () => {
  const claims = { scope: 'partner', partnerId: 'partner-1', orgId: null };
  return { useJwtClaims: () => ({ status: 'resolved' as const, claims }), getJwtClaims: () => claims };
});
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: () => null,
}));

const fetchMock = vi.mocked(fetchWithAuth);
const heads = (table: HTMLElement) => within(table).getAllByRole('columnheader').map((th) => th.textContent!.trim());
const firstCells = (table: HTMLElement) => within(table).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[0]!.textContent!.trim());
const cardIds = (testId: string) =>
  [...screen.getByTestId(testId).querySelectorAll(`li[data-testid^="${testId}-card-"]`)].map((li) => li.getAttribute('data-focus-row'));
const answer = (body: unknown) => fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status: 200 }));

beforeEach(() => fetchMock.mockReset());

describe('the change history', () => {
  const changes = [
    { id: 'c1', deviceId: 'd1', hostname: null, timestamp: '2026-07-02T12:00:00Z', changeType: 'software', changeAction: 'updated', subject: 'Google Chrome', beforeValue: { value: '119' }, afterValue: { value: '120' }, details: null },
    { id: 'c2', deviceId: 'd1', hostname: null, timestamp: '2026-07-01T12:00:00Z', changeType: 'service', changeAction: 'removed', subject: '', beforeValue: null, afterValue: null, details: null },
  ];
  const open = async () => {
    answer({ changes, total: 2, showing: 2, hasMore: false, nextCursor: null });
    render(<DeviceChangeHistoryTab deviceId="d1" />);
    return screen.findByRole('table');
  };

  it('as a table: its columns in their order, and one request', async () => {
    const table = await open();
    expect(heads(table)).toEqual(['When', 'Category', 'Operation', 'Subject', 'Change']);
    expect(within(table).getAllByRole('row')[1]).toHaveTextContent(/Google Chrome119120$/);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/changes?deviceId=d1&limit=100']);
  });

  it('as cards: what changed first, then when and how', async () => {
    const table = await open();
    expect(cardIds('change-history-cards')).toEqual(['c1', 'c2']);
    const card = screen.getByTestId('change-history-cards-card-c1');
    expect(card.textContent!.indexOf('Google Chrome')).toBe(0);
    for (const text of ['Installed Software', 'Updated', '119', '120']) expect(card).toHaveTextContent(text);
    expect(within(card).queryByText('Subject')).toBeNull();
    for (const place of [screen.getByTestId('change-history-cards-card-c2'), within(table).getAllByRole('row')[2]!]) {
      expect(within(place).getAllByText('Not reported')).toHaveLength(2);
    }
  });
});

describe('the IP history', () => {
  const ip = (n: number, over = {}) => ({ id: `ip-${n}`, interfaceName: 'eth0', ipAddress: `192.0.2.${n}`, ipType: 'ipv4', assignmentType: 'dhcp', firstSeen: '2026-12-01T00:00:00Z', lastSeen: '2026-12-02T00:00:00Z', isActive: true, ...over });
  const open = async (data: unknown[]) => {
    answer({ deviceId: 'd1', count: data.length, data });
    render(<DeviceIpHistoryTab deviceId="d1" />);
    return screen.findByRole('table');
  };

  it('as a table: its columns in their order, and one request', async () => {
    const table = await open([ip(1)]);
    expect(heads(table)).toEqual(['Interface', 'IP Address', 'Type', 'Assignment', 'First Seen', 'Last Seen', 'Status']);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/devices/d1/ip-history?limit=500&offset=0&active_only=false']);
  });

  it('as cards: the address first, and the same page of the list', async () => {
    await open(Array.from({ length: 26 }, (_, i) => ip(i + 1)));
    expect(cardIds('ip-history-cards')).toHaveLength(25);
    const card = screen.getByTestId('ip-history-cards-card-ip-1');
    expect(card.textContent!.indexOf('192.0.2.1')).toBe(0);
    for (const text of ['eth0', 'IPV4', 'DHCP', 'Active']) expect(card).toHaveTextContent(text);
    expect(within(card).queryByText('IP Address')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(cardIds('ip-history-cards')).toEqual(['ip-26']);
    // The row says which one of all the lines it is; the head counts as the first row.
    expect(screen.getByTestId('ip-history-table-row-ip-26')).toHaveAttribute('aria-rowindex', '27');
    expect(screen.getByRole('table')).toHaveAttribute('aria-rowcount', '27');
  });

  it('shows a missing value as in the table, also for an entry without an id', async () => {
    const table = await open([{ assignmentType: 'static' }]);
    const card = screen.getByTestId('ip-history-cards').querySelector('li')!;
    for (const place of [card, within(table).getAllByRole('row')[1]!]) expect(within(place).getAllByText('Not reported')).toHaveLength(4);
  });
});

describe('the policies of a device', () => {
  const feature = { featureType: 'maintenance', featurePolicyId: null, inlineSettings: {}, sourceLevel: 'organization', sourceTargetId: 'org-1', sourcePolicyId: 'pol-org', sourcePolicyName: 'Org Override', sourcePriority: 0 };
  const open = async () => {
    answer({
      deviceId: 'd1',
      features: { maintenance: feature },
      inheritanceChain: [
        { level: 'organization', targetId: 'org-1', policyId: 'pol-org', policyName: 'Org Override', priority: 3, featureTypes: ['maintenance'] },
        { level: 'partner', targetId: 'partner-1', policyId: 'pol-partner', policyName: 'MSP Baseline', priority: 0, featureTypes: ['maintenance'] },
      ],
      policyOwners: { 'pol-org': 'organization', 'pol-partner': 'partner' },
    });
    render(<DeviceEffectiveConfigTab deviceId="d1" />);
    return screen.findByRole('table');
  };

  it('as a table: its columns and rows in their order, with the links to the policies', async () => {
    const table = await open();
    expect(heads(table)).toEqual(['Priority', 'Level', 'Policy', 'Features']);
    expect(firstCells(table)).toEqual(['3', '0']);
    expect(within(table).getByRole('link', { name: 'MSP Baseline' })).toHaveAttribute('href', '/configuration-policies/pol-partner');
  });

  it('as cards: the policy first, its features, and why it lost one', async () => {
    await open();
    const cards = within(screen.getByTestId('effective-config-chain-cards')).getAllByRole('listitem');
    expect(cards.map((card) => within(card).getAllByRole('link')[0]!.textContent)).toEqual(['Org Override', 'MSP Baseline']);
    expect(cards[0]).toHaveTextContent('Priority3');
    expect(within(cards[0]!).getByTestId('chain-feature-contributed')).toHaveTextContent('Maintenance');
    expect(within(cards[1]!).getByTestId('chain-feature-overridden')).toHaveTextContent('Maintenance');
    expect(within(cards[1]!).getByTestId('chain-row-lost-reason')).toHaveTextContent('Org Override');
  });
});

describe('the boot performance', () => {
  const item = (name: string, impactScore: number | null, cpuTimeMs: number | null) =>
    ({ itemId: name, name, type: 'service', path: `C:\\${name}`, enabled: true, cpuTimeMs, diskIoBytes: null, impactScore });
  const boot = (id: string, at: string) => ({
    id, bootTimestamp: at, biosSeconds: null, osLoaderSeconds: 3, desktopReadySeconds: 20, totalBootSeconds: 28, startupItemCount: 3,
    startupItems: [item('bravo', 10, 300), item('alpha', 70, 100), item('charlie', null, null)],
  });
  const open = async () => {
    answer({ boots: [boot('b2', '2026-09-21T08:00:00Z'), boot('b1', '2026-09-20T08:00:00Z')], summary: null });
    render(<DeviceBootPerformanceTab deviceId="d1" timezone="UTC" />);
    return screen.findAllByRole('table');
  };
  const names = (table: HTMLElement) => firstCells(table).map((text) => text.split('C:')[0]);

  it('as tables: their columns in their order, and one request', async () => {
    const [startup, history] = await open();
    expect(heads(startup!)).toEqual(['Name', 'Type', 'Status', 'CPU Time', 'Disk I/O', 'Impact']);
    expect(heads(history!)).toEqual(['Timestamp', 'Total Time', 'BIOS', 'OS Loader', 'Desktop Ready', 'Startup Items']);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/devices/d1/boot-metrics?limit=30']);
  });

  it('sorts the table: the highest impact first, another column downwards first, then the other way', async () => {
    const [startup] = await open();
    const sortBy = (name: string) => fireEvent.click(within(startup!).getByRole('button', { name: new RegExp(name) }));
    expect(names(startup!)).toEqual(['alpha', 'bravo', 'charlie']);
    sortBy('CPU Time');
    expect(names(startup!)).toEqual(['bravo', 'alpha', 'charlie']);
    sortBy('CPU Time');
    expect(names(startup!)).toEqual(['charlie', 'alpha', 'bravo']);
    sortBy('Name');
    expect(names(startup!)).toEqual(['charlie', 'bravo', 'alpha']);
  });

  it('opens one boot at a time by a click anywhere on its row', async () => {
    const [, history] = await open();
    const row = (i: number) => within(history!).getAllByRole('row')[i]!;
    fireEvent.click(within(row(1)).getAllByRole('cell')[1]!);
    expect(within(history!).getAllByText(/Startup Items by Impact/)).toHaveLength(1);
    expect(row(2)).toHaveTextContent(/Startup Items by Impact/);
    fireEvent.click(within(row(3)).getAllByRole('cell')[1]!);
    expect(within(history!).getAllByText(/Startup Items by Impact/)).toHaveLength(1);
    expect(row(3)).toHaveTextContent(/Startup Items by Impact/);
  });

  it('as cards: the startup items with the same orders', async () => {
    await open();
    expect(cardIds('startup-items-cards')).toEqual(['alpha', 'bravo', 'charlie']);
    const order = screen.getByTestId('startup-items-cards-sort') as HTMLSelectElement;
    expect(order.value).toBe('impactScore:desc');
    fireEvent.change(order, { target: { value: 'cpuTimeMs:asc' } });
    expect(cardIds('startup-items-cards')).toEqual(['charlie', 'alpha', 'bravo']);
    fireEvent.change(order, { target: { value: '' } });
    expect(cardIds('startup-items-cards')).toEqual(['alpha', 'bravo', 'charlie']);
    const card = screen.getByTestId('startup-items-cards-card-bravo');
    for (const text of ['C:\\bravo', 'Service', 'Enabled', '300ms', '10']) expect(card).toHaveTextContent(text);
    expect(within(card).getAllByText('Not reported')).toHaveLength(1);
  });

  it('as cards: each boot, which opens once per tap, also with the keyboard', async () => {
    const [, history] = await open();
    expect(cardIds('boot-history-cards')).toEqual(['b2', 'b1']);
    const cards = screen.getByTestId('boot-history-cards');
    const toggle = within(screen.getByTestId('boot-history-cards-card-b1')).getByRole('button');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await act(async () => toggle.click());
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(cards).getByText(/Startup Items by Impact/)).toBeInTheDocument();
    toggle.focus();
    await userEvent.keyboard('{Enter}');
    expect(within(cards).queryByText(/Startup Items by Impact/)).toBeNull();
    await userEvent.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    for (const place of [screen.getByTestId('boot-history-cards-card-b1'), within(history!).getAllByRole('row')[1]!]) {
      expect(within(place).getByText('Not reported')).toBeInTheDocument();
    }
  });
});
