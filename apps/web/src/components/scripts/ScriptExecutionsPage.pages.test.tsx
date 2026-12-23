import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('./ScriptExecutionModal', () => ({ default: () => null }));

import ScriptExecutionsPage from './ScriptExecutionsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Run = { id: string; deviceId: string; deviceHostname: string; status: string; startedAt: string };
const run = (n: number, status = 'completed'): Run => ({
  id: `run-${n}`, deviceId: `d-${n}`, deviceHostname: `host-${n}`, status, startedAt: '2026-09-01T00:00:00.000Z',
});
let runs: Record<string, Run[]>;
/** Holds the answer of a list read back until it is called. */
let hold: ((url: string) => Promise<void> | undefined) | null;
let failing: ((url: string) => boolean) | null;

const listReads = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/executions?'));
const deferred = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };

beforeEach(() => {
  window.location.hash = '';
  runs = { s1: Array.from({ length: 120 }, (_, i) => run(i + 1, i % 40 === 5 ? 'failed' : 'completed')) };
  hold = null;
  failing = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input, 'http://x');
    const list = url.pathname.match(/^\/scripts\/(\w+)\/executions$/);
    if (list) {
      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const status = url.searchParams.get('status');
      if (status === 'cancelling') return json({ error: 'invalid status' }, 400);
      const rows = (runs[list[1]!] ?? []).filter((r) => !status || r.status === status);
      const answer = failing?.(input) ? json({ error: 'x' }, 500)
        : json({ data: rows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: rows.length } });
      await hold?.(input);
      return answer;
    }
    if (/^\/scripts\/\w+$/.test(url.pathname)) return json({ id: 's1', name: 'Cleanup', language: 'bash', osTypes: ['linux'], status: 'active' });
    return json({ data: [] });
  });
});
afterEach(() => { vi.useRealTimers(); });

const pickStatus = (value: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value } });

describe('ScriptExecutionsPage pages', () => {
  it('shows a page of the runs with the total of the server, and reads the next one', async () => {
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    expect(screen.getByTestId('script-runs-range')).toHaveTextContent('1–50 of 120');
    fireEvent.click(screen.getByTestId('script-runs-next'));
    expect(await screen.findByText('host-51')).toBeInTheDocument();
    expect(screen.queryByText('host-1')).toBeNull();
    expect(listReads()).toEqual(['/scripts/s1/executions?page=1&limit=50', '/scripts/s1/executions?page=2&limit=50']);
  });

  it('filters by status on the server, from page 1, with the count of that status', async () => {
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    fireEvent.click(screen.getByTestId('script-runs-next'));
    await screen.findByText('host-51');
    pickStatus('failed');
    expect(await screen.findByText('host-86')).toBeInTheDocument();
    expect(screen.getByTestId('script-runs-range')).toHaveTextContent('1–3 of 3');
    expect(listReads().at(-1)).toBe('/scripts/s1/executions?page=1&limit=50&status=failed');
  });

  it('says that search, period, sorting and "Stopping" look only at this page', async () => {
    runs.s1![3] = run(4, 'cancelling');
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'host-51' } });
    expect(screen.getByTestId('script-runs-page-only')).toHaveTextContent('this page');
    expect(screen.getByTestId('script-runs-empty')).toHaveTextContent('this page');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    expect(screen.queryByTestId('script-runs-page-only')).toBeNull();
    fireEvent.click(screen.getByText('Exit Code'));
    expect(screen.getByTestId('script-runs-page-only')).toBeInTheDocument();
    pickStatus('cancelling');
    expect(await screen.findByText('host-4')).toBeInTheDocument();
    expect(screen.queryByText('host-1')).toBeNull();
    expect(screen.getByTestId('script-runs-page-only')).toBeInTheDocument();
    expect(listReads().every((u) => !u.includes('cancelling'))).toBe(true);
  });

  it('polls the page on screen, never page 1', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    runs.s1![60] = run(61, 'running');
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    fireEvent.click(screen.getByTestId('script-runs-next'));
    await screen.findByText('host-61');
    const before = listReads().length;
    await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
    const polled = listReads().slice(before);
    expect(polled.length).toBeGreaterThanOrEqual(2);
    expect(new Set(polled)).toEqual(new Set(['/scripts/s1/executions?page=2&limit=50']));
    expect(screen.getByText('host-61')).toBeInTheDocument();
  });

  it('drops the answer for an earlier page or filter, also when it arrives last', async () => {
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    const slow = deferred();
    hold = (url) => (url.includes('page=2') ? slow.wait : undefined);
    fireEvent.click(screen.getByTestId('script-runs-next'));
    await waitFor(() => expect(listReads()).toHaveLength(2));
    // The rows of page 1 do not stand under the number of page 2.
    expect(screen.queryByText('host-1')).toBeNull();
    pickStatus('failed');
    await screen.findByText('host-6');
    await act(async () => slow.open());
    expect(screen.getByText('host-6')).toBeInTheDocument();
    expect(screen.queryByText('host-51')).toBeNull();
    expect(screen.getByTestId('script-runs-range')).toHaveTextContent('1–3 of 3');
  });

  it('drops the answer for an earlier script', async () => {
    runs.s2 = [{ ...run(900), deviceHostname: 'other-host' }];
    const slow = deferred();
    hold = (url) => (url.includes('/s1/') ? slow.wait : undefined);
    const { rerender } = render(<ScriptExecutionsPage scriptId="s1" />);
    await waitFor(() => expect(listReads()).toHaveLength(1));
    rerender(<ScriptExecutionsPage scriptId="s2" />);
    await screen.findByText('other-host');
    await act(async () => slow.open());
    expect(screen.getByText('other-host')).toBeInTheDocument();
    expect(screen.queryByText('host-1')).toBeNull();
  });

  it('says that a page could not be read instead of "none", and Retry reads that page', async () => {
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    failing = (url) => url.includes('page=2');
    fireEvent.click(screen.getByTestId('script-runs-next'));
    expect(await screen.findByTestId('script-runs-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('script-runs-empty')).toBeNull();
    failing = null;
    fireEvent.click(screen.getByTestId('script-runs-failed-retry'));
    expect(await screen.findByText('host-51')).toBeInTheDocument();
    expect(listReads().slice(-2)).toEqual(Array(2).fill('/scripts/s1/executions?page=2&limit=50'));
  });

  it('keeps page and status in the address', async () => {
    window.location.hash = '#page=2&status=completed';
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-53');
    expect(listReads().at(-1)).toBe('/scripts/s1/executions?page=2&limit=50&status=completed');
    pickStatus('failed');
    await screen.findByText('host-6');
    expect(window.location.hash).toBe('#status=failed');
  });
});
