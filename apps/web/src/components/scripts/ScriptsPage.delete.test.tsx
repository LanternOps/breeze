import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import ScriptsPage from './ScriptsPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ user: null, tokens: null }),
    { getState: () => ({ user: null, tokens: null }) },
  ),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToastMock = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToastMock(a) }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(() => ({ currentOrgId: null, organizations: [] }), {
    getState: () => ({ currentOrgId: null, organizations: [] }),
  }),
}));
vi.mock('./ScriptList', () => ({
  default: ({ scripts, onDelete }: { scripts: Array<{ id: string; name: string }>; onDelete?: (s: { id: string; name: string }) => void }) => (
    <div>
      {scripts.map((s) => (
        <button key={s.id} type="button" onClick={() => onDelete?.(s)}>
          Delete {s.name}
        </button>
      ))}
    </div>
  ),
}));

const row = { id: 's1', name: 'Cleanup', language: 'bash', category: 'maintenance', osTypes: ['linux'], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('ScriptsPage row delete', () => {
  beforeEach(() => {
    vi.mocked(fetchWithAuth).mockReset();
    showToastMock.mockReset();
    vi.mocked(fetchWithAuth).mockImplementation(async (input, init) => {
      if (String(input) === '/scripts/s1' && init?.method === 'DELETE') return json({ success: true });
      return json({ data: String(input).startsWith('/scripts?') ? [row] : [] });
    });
  });
  afterEach(() => vi.useRealTimers());

  it('confirms in a dialog, offers undo, and sends the DELETE only after the undo window', async () => {
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByText('Delete Cleanup'));
    expect(screen.getByTestId('script-delete-dialog')).toBeInTheDocument();
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('script-delete-confirm'));
    expect(showToastMock.mock.calls.some(([t]) => t.type === 'undo')).toBe(true);
    const deletes = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'DELETE');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4999);
    });
    expect(deletes()).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(deletes()).toHaveLength(1);
    expect(showToastMock.mock.calls.some(([t]) => t.type === 'success' && /deleted/i.test(t.message))).toBe(true);
  });

  it('does not send the DELETE when the undo is used', async () => {
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByText('Delete Cleanup'));
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('script-delete-confirm'));
    const undo = showToastMock.mock.calls.map(([t]) => t).find((t) => t.type === 'undo');
    act(() => undo.onUndo());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
  });
});
