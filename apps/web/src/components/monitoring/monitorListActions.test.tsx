import '@/lib/i18n';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MONITOR_BULK_MAX } from '@breeze/shared';
import { useMonitorListActions, type MonitorRow } from './monitorListActions';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const rows: MonitorRow[] = [
  { id: 'm-1', name: 'Disk usage', kind: 'disk', severity: 'high', enabled: true, orgId: 'org-1', partnerId: null },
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

  it('gates every action on alerts:write, caps it, and keeps Delete the only row action', () => {
    const { hook } = setup();
    for (const a of hook.result.current.actions) {
      expect(a.permission).toBe('alerts:write');
      expect(a.maxTargets).toBe(MONITOR_BULK_MAX);
    }
    expect(hook.result.current.actions.filter((a) => a.surfaces.includes('row')).map((a) => a.id)).toEqual(['delete']);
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
});
