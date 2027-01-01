import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// jsdom applies no CSS: with the phone cards each row would be there twice.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const modal = vi.hoisted(() => ({ onExecute: null as null | ((...args: unknown[]) => Promise<unknown>) }));
vi.mock('./ScriptExecutionModal', () => ({
  default: ({ onExecute }: { onExecute: (...args: unknown[]) => Promise<unknown> }) => { modal.onExecute = onExecute; return null; },
}));

import ScriptExecutionsPage from './ScriptExecutionsPage';
import { useAuthStore } from '../../stores/auth';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Run = { id: string; deviceId: string; deviceHostname: string; status: string; startedAt: string };
const run = (n: number, status = 'completed'): Run => ({
  id: `run-${n}`, deviceId: `d-${n}`, deviceHostname: `host-${n}`, status, startedAt: '2026-09-01T00:00:00.000Z',
});
let runs: Record<string, Run[]>;
/** Holds the answer of a list read back until it is called. */
let hold: ((url: string) => Promise<void> | undefined) | null;
let failing: ((url: string) => boolean) | null;

/** The counting reads (`limit=1`) are no reads of the list. */
const listReads = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/executions?') && !u.includes('&limit=1&') && !u.endsWith('&limit=1'));
const counts = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => /&limit=1(&|$)/.test(u));
/** Every text that was on screen, also for one moment. */
const textsShown = () => {
  let texts = '';
  const observer = new MutationObserver((changes) => {
    for (const change of changes) for (const node of change.addedNodes) texts += `${node.textContent}\n`;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => { observer.disconnect(); return texts; };
};
const deferred = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };

beforeEach(() => {
  window.location.hash = '';
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'scripts', action: 'execute' }] } as never, preferencesUnread: false });
  runs = { s1: Array.from({ length: 120 }, (_, i) => run(i + 1, i % 40 === 5 ? 'failed' : 'completed')) };
  hold = null;
  failing = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input, 'http://x');
    if (url.pathname.endsWith('/execute')) throw new TypeError('Failed to fetch');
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
    expect(screen.getByTestId('script-runs-pager-range')).toHaveTextContent('1–50 of 120');
    fireEvent.click(screen.getByTestId('script-runs-pager-next'));
    expect(await screen.findByText('host-51')).toBeInTheDocument();
    expect(screen.queryByText('host-1')).toBeNull();
    expect(listReads()).toEqual(['/scripts/s1/executions?page=1&limit=50', '/scripts/s1/executions?page=2&limit=50']);
  });

  it('filters by status on the server, from page 1, with the count of that status', async () => {
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    fireEvent.click(screen.getByTestId('script-runs-pager-next'));
    await screen.findByText('host-51');
    pickStatus('failed');
    // The page before holds some of them too: wait for the filtered one.
    await waitFor(() => expect(screen.getByTestId('script-runs-pager-range')).toHaveTextContent('1–3 of 3'));
    expect(screen.getByText('host-86')).toBeInTheDocument();
    expect(screen.getByTestId('script-runs-pager-range')).toHaveTextContent('1–3 of 3');
    // One request, and not one of page 2 of the new status before it.
    expect(listReads().slice(2)).toEqual(['/scripts/s1/executions?page=1&limit=50&status=failed']);
  });

  it('says that search, period, sorting and "Stopping" look only at this page', async () => {
    runs.s1![3] = run(4, 'cancelling');
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    fireEvent.change(screen.getByTestId('script-runs-search'), { target: { value: 'host-51' } });
    expect(screen.getByTestId('script-runs-page-only')).toHaveTextContent('this page');
    expect(screen.getByTestId('script-runs-empty')).toHaveTextContent('this page');
    fireEvent.change(screen.getByTestId('script-runs-search'), { target: { value: '' } });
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
    fireEvent.click(screen.getByTestId('script-runs-pager-next'));
    await screen.findByText('host-61');
    const before = listReads().length;
    for (let i = 0; i < 5; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    const polled = listReads().slice(before);
    expect(polled.length).toBeGreaterThanOrEqual(2);
    expect(new Set(polled)).toEqual(new Set(['/scripts/s1/executions?page=2&limit=50']));
    expect(screen.getByText('host-61')).toBeInTheDocument();
  });

  it('follows the list for a while after a start whose outcome is not known: the run can come a moment later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    fireEvent.click(screen.getByText('Run Script'));
    await act(async () => { await modal.onExecute!('s1', ['d-new'], {}, 'system').catch(() => undefined); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    runs.s1!.unshift({ ...run(500), deviceHostname: 'host-new' });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByText('host-new')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    const lists = listReads().length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(listReads()).toHaveLength(lists);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/execute'))).toHaveLength(1);
  });

  describe('with a finished status chosen', () => {
    /** Without the first read of the page, from before it took the address over. */
    const failedReads = () => listReads().filter((u) => u.endsWith('&status=failed'));
    const start = async (open: string) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      runs.s1![60] = run(61, open);
      window.location.hash = '#status=failed';
      render(<ScriptExecutionsPage scriptId="s1" />);
      await screen.findByText('host-6');
    };
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    it.each(['pending', 'queued', 'running', 'cancelling'])('reads again every 30 s while a run is %s, and shows it once it failed', async (open) => {
      await start(open);
      await wait(29_000);
      expect(failedReads()).toHaveLength(1);
      await wait(2_000);
      expect(failedReads()).toHaveLength(2);
      runs.s1![60] = run(61, 'failed');
      await wait(30_000);
      expect(screen.getByText('host-61')).toBeInTheDocument();
      expect(new Set(failedReads())).toEqual(new Set(['/scripts/s1/executions?page=1&limit=50&status=failed']));
    });

    it('stops once no run can change any more, and not before it has read the list after the last one', async () => {
      await start('running');
      runs.s1![60] = run(61, 'failed');
      await wait(31_000);
      expect(screen.getByText('host-61')).toBeInTheDocument();
      const [lists, counted] = [failedReads().length, counts().length];
      await wait(120_000);
      expect(failedReads()).toHaveLength(lists);
      expect(counts()).toHaveLength(counted);
    });

    /** No answer comes, and run 61 did start. */
    const startWithoutAnswer = async () => {
      fireEvent.click(screen.getByText('Run Script'));
      runs.s1![60] = run(61, 'running');
      await act(async () => { await modal.onExecute!('s1', ['d-61'], {}, 'system').catch(() => undefined); });
    };

    it('takes the reads up again after a start whose outcome is not known', async () => {
      await start('completed');
      await wait(31_000);
      const lists = failedReads().length;
      await wait(60_000);
      expect(failedReads()).toHaveLength(lists);
      await startWithoutAnswer();
      await wait(150_000);
      runs.s1![60] = run(61, 'failed');
      await wait(31_000);
      expect(screen.getByText('host-61')).toBeInTheDocument();
    });

    it('does not end the reads by a count from before such a start', async () => {
      await start('completed');
      const slow = deferred();
      hold = (url) => (/&limit=1(&|$)/.test(url) ? slow.wait : undefined);
      await wait(30_500);
      await startWithoutAnswer();
      hold = null;
      await act(async () => slow.open());
      await wait(150_000);
      runs.s1![60] = run(61, 'failed');
      await wait(31_000);
      expect(screen.getByText('host-61')).toBeInTheDocument();
    });

    it('goes on when the read after the last run ended fails', async () => {
      await start('running');
      runs.s1![60] = run(61, 'failed');
      failing = (url) => url.includes('&limit=50');
      await wait(31_000);
      expect(screen.queryByText('host-61')).toBeNull();
      failing = null;
      await wait(30_000);
      expect(screen.getByText('host-61')).toBeInTheDocument();
    });

    it('counts once at a time, also when the count takes longer than the wait', async () => {
      await start('running');
      const slow = deferred();
      hold = (url) => (/&limit=1(&|$)/.test(url) ? slow.wait : undefined);
      await wait(31_000);
      const first = counts().length;
      expect(first).toBeGreaterThan(0);
      for (let i = 0; i < 95; i += 1) await wait(1_000);
      expect(counts()).toHaveLength(first);
      expect(failedReads()).toHaveLength(1);
      hold = null;
      await act(async () => slow.open());
      await wait(100);
      expect(failedReads()).toHaveLength(2);
    });

    it('reads nothing in a tab that was hidden while it counted, and reads at once when the person comes back', async () => {
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      try {
        await start('running');
        const slow = deferred();
        hold = (url) => (/&limit=1(&|$)/.test(url) ? slow.wait : undefined);
        await wait(31_000);
        visible.mockReturnValue('hidden');
        hold = null;
        await act(async () => slow.open());
        for (let i = 0; i < 90; i += 1) await wait(1_000);
        expect(failedReads()).toHaveLength(1);
        runs.s1![60] = run(61, 'failed');
        visible.mockReturnValue('visible');
        await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
        await wait(100);
        expect(failedReads()).toHaveLength(2);
        expect(screen.getByText('host-61')).toBeInTheDocument();
      } finally {
        visible.mockRestore();
      }
    });

    it('goes on when it cannot learn whether runs are open', async () => {
      await start('completed');
      failing = (url) => /&limit=1(&|$)/.test(url);
      await wait(31_000);
      await wait(30_000);
      expect(failedReads()).toHaveLength(3);
    });
  });

  it('keeps rows and count together while another filter is read', async () => {
    // Running, so that only the read on its way can take its tick box away.
    runs.s1![0] = run(1, 'running');
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    expect(screen.getByTestId('script-runs-table-select-run-1')).toBeEnabled();
    const slow = deferred();
    hold = (url) => (url.includes('status=failed') ? slow.wait : undefined);
    pickStatus('failed');
    await waitFor(() => expect(listReads()).toHaveLength(2));
    // Until it answers, the rows and the count are both of before, and no row can be ticked.
    expect(screen.getByTestId('script-runs-pager-range')).toHaveTextContent('1–50 of 120');
    expect(screen.getByText('host-1')).toBeInTheDocument();
    expect(screen.getByTestId('script-runs-table-select-run-1')).toBeDisabled();
    await act(async () => slow.open());
    expect(await screen.findByText('host-6')).toBeInTheDocument();
    expect(screen.getByTestId('script-runs-pager-range')).toHaveTextContent('1–3 of 3');
  });

  it('does not say "none" of a filter that is still being read', async () => {
    runs.s1![70] = run(71, 'cancelling');
    window.location.hash = '#status=failed';
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-6');
    const shown = textsShown();
    const slow = deferred();
    hold = (url) => (url.endsWith('page=1&limit=100') ? slow.wait : undefined);
    window.location.hash = '#status=cancelling&size=100';
    await waitFor(() => expect(listReads().at(-1)).toBe('/scripts/s1/executions?page=1&limit=100'));
    await act(async () => slow.open());
    expect(await screen.findByText('host-71')).toBeInTheDocument();
    expect(shown()).not.toMatch(/No executions found/i);
  });

  it('steps back from a page past the end, and never calls it empty on the way', async () => {
    window.location.hash = '#page=9';
    const shown = textsShown();
    render(<ScriptExecutionsPage scriptId="s1" />);
    expect(await screen.findByText('host-101')).toBeInTheDocument();
    expect(shown()).not.toMatch(/No executions found/i);
  });

  it('drops the answer for an earlier page or filter, also when it arrives last', async () => {
    render(<ScriptExecutionsPage scriptId="s1" />);
    await screen.findByText('host-1');
    const slow = deferred();
    hold = (url) => (url.includes('page=2') ? slow.wait : undefined);
    fireEvent.click(screen.getByTestId('script-runs-pager-next'));
    await waitFor(() => expect(listReads()).toHaveLength(2));
    // The rows of page 1 are marked as those of before until page 2 is there.
    await waitFor(() => expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByText('host-1')).toBeInTheDocument();
    expect(screen.queryByText('host-51')).toBeNull();
    pickStatus('failed');
    await waitFor(() => expect(screen.getByTestId('script-runs-pager-range')).toHaveTextContent('1–3 of 3'));
    expect(screen.queryByText('host-1')).toBeNull();
    await act(async () => slow.open());
    expect(screen.getByText('host-6')).toBeInTheDocument();
    expect(screen.queryByText('host-51')).toBeNull();
    expect(screen.getByTestId('script-runs-pager-range')).toHaveTextContent('1–3 of 3');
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
    fireEvent.click(screen.getByTestId('script-runs-pager-next'));
    expect(await screen.findByTestId('script-runs-state-error')).toBeInTheDocument();
    expect(screen.queryByTestId('script-runs-empty')).toBeNull();
    failing = null;
    fireEvent.click(screen.getByTestId('script-runs-state-retry'));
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
    expect(window.location.hash).toBe('#size=50&status=failed');
  });

  describe('the script or its runs could not be read', () => {
    const answer = (match: (url: string) => boolean, response: () => Promise<Response>) => {
      const before = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: string) => (match(url) ? response() : before(url)));
      return () => { fetchMock.mockImplementation(before); };
    };
    const fault = async () => new Response('{}', { status: 500 });
    const refused = async () => new Response('{}', { status: 403 });
    const isScript = (url: string) => url === '/scripts/s1';
    const isRuns = (url: string) => url.startsWith('/scripts/s1/executions?');

    it.each([
      ['a server fault', fault],
      ['a network error', async () => { throw new TypeError('Failed to fetch'); }],
    ])('%s of both is one error, and Retry reads both again', async (_name, failure) => {
      const mend = answer((url) => url.startsWith('/scripts/s1'), failure);
      render(<ScriptExecutionsPage scriptId="s1" />);
      expect(await screen.findByTestId('script-error')).toHaveTextContent('Failed to fetch script');
      expect(screen.queryByTestId('script-runs-empty')).toBeNull();
      mend();
      fireEvent.click(screen.getByTestId('script-error-action'));
      expect(await screen.findByText('host-1')).toBeInTheDocument();
      expect(screen.queryByTestId('script-error')).toBeNull();
    });

    it('a refusal says that access is missing, without Retry', async () => {
      answer((url) => url.startsWith('/scripts/s1'), refused);
      render(<ScriptExecutionsPage scriptId="s1" />);
      expect(await screen.findByTestId('script-forbidden')).toBeInTheDocument();
      expect(screen.queryByTestId('script-forbidden-retry')).toBeNull();
      expect(screen.getByTestId('script-forbidden-action')).toHaveAttribute('href', '/scripts');
    });

    it('the runs stay when only the script failed, and Retry reads only the script', async () => {
      const mend = answer(isScript, fault);
      render(<ScriptExecutionsPage scriptId="s1" />);
      await screen.findByText('host-1');
      const notice = await screen.findByTestId('script-unread');
      expect(screen.queryByText('Loading...')).toBeNull();
      const reads = listReads().length;
      mend();
      fireEvent.click(notice.querySelector('button')!);
      await waitFor(() => expect(screen.queryByTestId('script-unread')).toBeNull());
      expect(screen.getByText('host-1')).toBeInTheDocument();
      expect(listReads()).toHaveLength(reads);
    });

    it('without the script, the filter and the pager go on working, also when nothing matches', async () => {
      answer(isScript, fault);
      render(<ScriptExecutionsPage scriptId="s1" />);
      await screen.findByText('host-1');
      pickStatus('running');
      expect(await screen.findByTestId('script-runs-state-no-match')).toBeInTheDocument();
      expect(screen.queryByTestId('script-error')).toBeNull();
      pickStatus('failed');
      expect(await screen.findByText('host-6')).toBeInTheDocument();
    });

    it('a page read again stays under a notice when that fails, and goes when it is refused', async () => {
      runs.s1![0] = run(1, 'running');
      vi.useFakeTimers({ shouldAdvanceTime: true });
      render(<ScriptExecutionsPage scriptId="s1" />);
      await screen.findByText('host-1');
      const mend = answer(isRuns, fault);
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
      expect(await screen.findByTestId('script-runs-stale')).toHaveTextContent('could not be refreshed');
      expect(screen.getByText('host-1')).toBeInTheDocument();
      mend();
      fireEvent.click(screen.getByTestId('script-runs-stale').querySelector('button')!);
      await waitFor(() => expect(screen.queryByTestId('script-runs-stale')).toBeNull());
      answer(isRuns, refused);
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
      expect(await screen.findByTestId('script-runs-state-forbidden')).toHaveTextContent(/access/i);
      expect(screen.queryByText('host-1')).toBeNull();
    });

    it('refused runs say that access is missing, without Retry and without "none"', async () => {
      answer(isRuns, refused);
      render(<ScriptExecutionsPage scriptId="s1" />);
      expect(await screen.findByTestId('script-runs-state-forbidden')).toHaveTextContent(/access/i);
      expect(screen.queryByTestId('script-runs-state-retry')).toBeNull();
      expect(screen.queryByTestId('script-runs-empty')).toBeNull();
    });
  });
});
