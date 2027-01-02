import '@/lib/i18n';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MONITOR_BULK_MAX } from '@breeze/shared';
import { MONITOR_ATTACH_MAX } from './attachMonitors';
import { useMonitorListActions, type MonitorRow } from './monitorListActions';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const rows: MonitorRow[] = [
  { id: 'm-1', name: 'Disk usage', kind: 'disk', severity: 'high', enabled: true, orgId: 'org-1', partnerId: null, attachmentCount: 1 },
];

function setup() {
  const refresh = vi.fn();
  const hook = renderHook(() => useMonitorListActions({ rows, refresh }));
  const action = (id: string) => hook.result.current.actions.find((a) => a.id === id)!;
  return { hook, action, refresh };
}

describe('useMonitorListActions (#7947 W7b)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true, status: 204, json: vi.fn().mockResolvedValue({}) } as unknown as Response);
  });

  it('gates every action on alerts:write, caps it, and offers Attach and Delete on a row and on a selection', () => {
    const { hook } = setup();
    for (const a of hook.result.current.actions) {
      expect(a.permission).toBe('alerts:write');
      if (a.surfaces.includes('bulk')) expect(a.maxTargets).toBe(a.id === 'attach' ? MONITOR_ATTACH_MAX : MONITOR_BULK_MAX);
    }
    expect(hook.result.current.actions.filter((a) => a.surfaces.includes('row')).map((a) => a.id)).toEqual(['attach', 'delete']);
    expect(hook.result.current.actions.filter((a) => a.surfaces.includes('bulk')).map((a) => a.id)).toEqual(['enable', 'disable', 'attach', 'delete']);
  });

  it('deletes a single target through the row route, naming it in the confirmation', async () => {
    const { hook, action, refresh } = setup();
    await act(() => action('delete').run({ mode: 'ids', ids: ['m-1'], facts: [] }));
    expect(fetchMock).not.toHaveBeenCalled();
    render(<>{hook.result.current.element}</>);
    expect(screen.getByText(/Delete monitor Disk usage\?/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('monitors-list-delete-confirm'));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/monitor-definitions/m-1', { method: 'DELETE' });
  });

  it.each([['delete'], ['disable']])('%s: a late answer to a closed question leaves the next one alone', async (id) => {
    const answers: Array<(ok: boolean) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => {
      answers.push((ok) => resolve({ ok, status: ok ? 200 : 500, json: async () => ({ total: 1, succeeded: 1, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [] }) } as unknown as Response));
    }));
    function Host() {
      const { actions, element } = useMonitorListActions({ rows, refresh: vi.fn() });
      return <><button data-testid="ask" onClick={() => void actions.find((a) => a.id === id)!.run({ mode: 'ids', ids: ['m-1'], facts: [] })} />{element}</>;
    }
    render(<Host />);
    const confirm = () => screen.findByTestId(`monitors-list-${id}-confirm`);
    const close = () => act(() => { window.location.hash = `#q=${Math.random()}`; window.dispatchEvent(new HashChangeEvent('hashchange')); });

    fireEvent.click(screen.getByTestId('ask'));
    fireEvent.click(await confirm());
    close();
    await waitFor(() => expect(screen.queryByTestId(`monitors-list-${id}-dialog`)).toBeNull());
    fireEvent.click(screen.getByTestId('ask'));
    // The next question is not busy with the first one's request.
    expect(await confirm()).not.toHaveAttribute('aria-disabled', 'true');
    await act(async () => answers[0]!(true));
    expect(screen.getByTestId(`monitors-list-${id}-dialog`)).toBeInTheDocument();

    fireEvent.click(await confirm());
    expect(answers).toHaveLength(2);
    expect(await confirm()).toHaveAttribute('aria-disabled', 'true');
    await act(async () => answers[1]!(true));
    await waitFor(() => expect(screen.queryByTestId(`monitors-list-${id}-dialog`)).toBeNull());
  });

  it('the question of Disable keeps naming its monitor when the list no longer holds it', async () => {
    const hook = renderHook(({ list }) => useMonitorListActions({ rows: list, refresh: vi.fn() }), { initialProps: { list: rows } });
    await act(() => hook.result.current.actions.find((a) => a.id === 'disable')!.run({ mode: 'ids', ids: ['m-1'], facts: [] }));
    hook.rerender({ list: [] });
    render(<>{hook.result.current.element}</>);
    expect(screen.getByTestId('monitors-list-disable-dialog')).toHaveTextContent('Disable monitor Disk usage?');
    expect(screen.getByTestId('monitors-list-disable-dialog')).toHaveTextContent('It is attached to 1 configuration policy');
  });
});
