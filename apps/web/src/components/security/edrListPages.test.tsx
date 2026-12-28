import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { useAuthStore } from '../../stores/auth';
import S1ThreatListOfPage from './S1ThreatList';
import { useS1Quarantine } from './edr/useS1Quarantine';
import HuntressIncidentList from './HuntressIncidentList';

/** The list with what the page keeps for it. */
function S1ThreatList() {
  return <S1ThreatListOfPage quarantine={useS1Quarantine()} />;
}

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: 'x', json: async () => body }) as Response;
const deferred = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };

/** Every text that was on screen, also for one moment. */
const textsShown = () => {
  let texts = '';
  const observer = new MutationObserver((changes) => {
    for (const change of changes) for (const node of change.addedNodes) texts += `${node.textContent}\n`;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => { observer.disconnect(); return texts; };
};

const LISTS = [
  {
    name: 'S1ThreatList', List: S1ThreatList, path: '/s1/threats', id: 's1',
    row: (n: number) => ({ id: `t${n}`, orgId: 'org-1', deviceId: `d${n}`, threatName: `Item ${n}`, severity: 'high', status: 'active' }),
    answer: (data: unknown[], total: number) => ({ data, pagination: { total } }),
    none: 'No SentinelOne threats found.',
  },
  {
    name: 'HuntressIncidentList', List: HuntressIncidentList, path: '/huntress/incidents', id: 'huntress',
    row: (n: number) => ({ id: `t${n}`, orgId: 'org-1', deviceId: `d${n}`, title: `Item ${n}`, severity: 'high', status: 'open' }),
    answer: (data: unknown[], total: number) => ({ data, total }),
    none: 'No Huntress incidents found.',
  },
];

describe.each(LISTS)('$name pages', ({ List, path, id, row, answer, none }) => {
  let count: number;
  let failing: boolean;
  let hold: ((params: URLSearchParams) => Promise<void> | undefined) | null;
  const reads = () => fetchMock.mock.calls.map(([u]) => new URL(String(u), 'http://x')).filter((u) => u.pathname === path)
    .map((u) => ({ limit: u.searchParams.get('limit'), offset: u.searchParams.get('offset') ?? '0', severity: u.searchParams.get('severity') }));
  const rowShown = (text: string) => waitFor(() => expect(within(screen.getByTestId('responsive-table-desktop')).getByText(text)).toBeInTheDocument());
  const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

  beforeEach(() => {
    window.history.replaceState(null, '', window.location.pathname);
    count = 230;
    failing = false;
    hold = null;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input, 'http://x');
      if (url.pathname !== path) return json({ success: true });
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      // A severity narrows the list to its first 120.
      const total = url.searchParams.get('severity') ? Math.min(count, 120) : count;
      const res = failing ? json({}, 500)
        : json(answer(Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => row(offset + i + 1)), total));
      await hold?.(url.searchParams);
      return res;
    });
  });

  it('reads the next page, with the total', async () => {
    render(<List />);
    expect(await screen.findByTestId(`${id}-pages-range`)).toHaveTextContent('1–100 of 230');
    fireEvent.click(screen.getByTestId(`${id}-pages-next`));
    await rowShown('Item 101');
    expect(desktop().queryByText('Item 1')).toBeNull();
    expect(screen.getByTestId(`${id}-pages-range`)).toHaveTextContent('101–200 of 230');
    expect(reads()).toEqual([{ limit: '100', offset: '0', severity: null }, { limit: '100', offset: '100', severity: null }]);
  });

  it('starts at page 1 after a change of a filter, in one read', async () => {
    render(<List />);
    fireEvent.click(await screen.findByTestId(`${id}-pages-next`));
    await rowShown('Item 101');
    fireEvent.click(screen.getByTestId(`${id}-filter-quick-high`));
    await waitFor(() => expect(screen.getByTestId(`${id}-pages-range`)).toHaveTextContent('1–100 of 120'));
    expect(reads().slice(2)).toEqual([{ limit: '100', offset: '0', severity: 'high' }]);
  });

  it('never lets an older answer replace a newer one', async () => {
    render(<List />);
    await screen.findByTestId(`${id}-pages-range`);
    const slow = deferred();
    hold = (params) => (params.get('offset') === '100' ? slow.wait : undefined);
    fireEvent.click(screen.getByTestId(`${id}-pages-next`));
    await waitFor(() => expect(reads()).toHaveLength(2));
    fireEvent.click(screen.getByTestId(`${id}-filter-quick-high`));
    await rowShown('Item 1');
    await act(async () => slow.open());
    expect(desktop().getByText('Item 1')).toBeInTheDocument();
    expect(desktop().queryByText('Item 101')).toBeNull();
    expect(screen.getByTestId(`${id}-pages-range`)).toHaveTextContent('1–100 of 120');
  });

  it('steps back when the page is gone', async () => {
    render(<List />);
    fireEvent.click(await screen.findByTestId(`${id}-pages-last`));
    await rowShown('Item 201');
    count = 150;
    const shown = textsShown();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await rowShown('Item 101');
    expect(screen.getByTestId(`${id}-pages-range`)).toHaveTextContent('101–150 of 150');
    // Between the empty answer and the page before it, nothing said "none".
    expect(shown()).not.toContain(none);
  });

  it('claims no empty list after a failed read, and Retry reads the same page', async () => {
    render(<List />);
    fireEvent.click(await screen.findByTestId(`${id}-pages-next`));
    await rowShown('Item 101');
    failing = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByTestId(`${id}-error`);
    expect(screen.queryByText(none)).toBeNull();
    expect(screen.queryByText(/^0 /)).toBeNull();
    failing = false;
    fireEvent.click(screen.getByTestId(`${id}-error-retry`));
    await rowShown('Item 101');
    expect(reads().at(-1)).toEqual({ limit: '100', offset: '100', severity: null });
  });
});

describe('S1ThreatList action on a later page', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
  });

  it('goes to the row that the question names, and the page stays', async () => {
    window.history.replaceState(null, '', window.location.pathname);
    const { row, answer } = LISTS[0]!;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input, 'http://x');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      return url.pathname === '/s1/threats'
        ? json(answer(Array.from({ length: 100 }, (_, i) => row(offset + i + 1)), 230))
        : json({ success: true });
    });
    render(<S1ThreatList />);
    fireEvent.click(await screen.findByTestId('s1-pages-next'));
    fireEvent.click(await screen.findByText('Item 105', { selector: '[data-testid=responsive-table-desktop] button' }));
    fireEvent.click(within(screen.getByTestId('s1-details')).getByTestId('s1-threat-quarantine-t105'));
    expect(screen.getByTestId('threat-action-dialog')).toHaveTextContent('Item 105');
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/s1/threats'))).toHaveLength(3));
    const sent = fetchMock.mock.calls.find(([u]) => u === '/s1/threat-action')!;
    expect(JSON.parse(String((sent[1] as RequestInit).body))).toEqual({ orgId: 'org-1', action: 'quarantine', threatIds: ['t105'] });
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('offset=100');
    expect(await screen.findByTestId('s1-row-t105')).toBeInTheDocument();
  });
});
