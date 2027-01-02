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
    const question = screen.getByTestId('script-delete-dialog');
    expect(question).toHaveTextContent('Delete “Cleanup”?');
    expect(question).toHaveTextContent('Jobs and flows that use it can no longer run it. You can undo this for 20 seconds after you confirm.');
    expect(question).not.toHaveTextContent('cannot be undone');
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('script-delete-confirm'));
    expect(showToastMock.mock.calls.some(([t]) => t.type === 'undo')).toBe(true);
    const deletes = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'DELETE');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(19_999);
    });
    expect(deletes()).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(deletes()).toHaveLength(1);
    expect(showToastMock.mock.calls.some(([t]) => t.type === 'success' && /deleted/i.test(t.message))).toBe(true);
  });

  it('a script that is already on its way out is not deleted a second time', async () => {
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByText('Delete Cleanup'));
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('script-delete-confirm'));
    fireEvent.click(screen.getByText('Delete Cleanup'));
    fireEvent.click(screen.getByTestId('script-delete-confirm'));
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
  });

  it('a list on screen is read again when a script was deleted from its own page', async () => {
    render(<ScriptsPage />);
    await screen.findByText('Delete Cleanup');
    const reads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).startsWith('/scripts?')).length;
    const before = reads();
    await act(async () => { window.dispatchEvent(new Event('breeze:scripts-deleted')); });
    expect(reads()).toBe(before + 1);
  });

  it('does not send the DELETE when the undo is used', async () => {
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByText('Delete Cleanup'));
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('script-delete-confirm'));
    const undo = showToastMock.mock.calls.map(([t]) => t).find((t) => t.type === 'undo');
    act(() => undo.onUndo());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000);
    });
    expect(vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
  });
});

describe('ScriptsPage row delete, when the person leaves or Undo is late', () => {
  const deletes = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'DELETE');
  const undoToast = () => showToastMock.mock.calls.map(([t]) => t).find((t) => t.type === 'undo');
  beforeEach(async () => {
    vi.mocked(fetchWithAuth).mockReset();
    showToastMock.mockReset();
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => json({ data: String(input).startsWith('/scripts?') ? [row] : [] }));
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByText('Delete Cleanup'));
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('script-delete-confirm'));
  });
  afterEach(() => vi.useRealTimers());

  it('sends the confirmed DELETE at once when the page goes away, and only once', async () => {
    window.dispatchEvent(new Event('pagehide'));
    expect(deletes()).toEqual([['/scripts/s1', { method: 'DELETE', keepalive: true }]]);
    window.dispatchEvent(new Event('pagehide'));
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(deletes()).toHaveLength(1);
  });

  it('says that Undo came too late once the DELETE is on its way', async () => {
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    act(() => undoToast().onUndo());
    expect(showToastMock).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('Cleanup') }));
    expect(showToastMock.mock.calls.some(([t]) => /was not deleted/i.test(t.message))).toBe(false);
  });

  it('sends nothing after an Undo in time, also when the page goes away', async () => {
    act(() => undoToast().onUndo());
    window.dispatchEvent(new Event('pagehide'));
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(deletes()).toHaveLength(0);
  });
});
