import { render, screen, waitFor, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('./wispActivity', async (orig) => ({ ...(await orig<typeof import('./wispActivity')>()), fetchWispActivity: h.fetch }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

import WispWorkersPanel from './WispWorkersPanel';

const mk = (title: string, kind: string, extra: Record<string, unknown> = {}) => ({
  id: `i-${kind}-${title}`, at: new Date(Date.now() - 3600_000).toISOString(), kind, orgId: null, title, detail: null, href: null, costCents: null, ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.fetch.mockResolvedValue({ items: [], nextCursor: null, current: null });
});

describe('WispWorkersPanel', () => {
  it('lists only specialist items, five at most', async () => {
    const items = [
      ...Array.from({ length: 7 }, (_, i) => mk(`spec${i}`, 'specialist', i === 0 ? { href: '/ai-agents/runs/1', detail: 'checking disks' } : i === 1 ? { href: 'https://evil.example' } : {})),
      mk('concernA', 'concern'), mk('briefA', 'brief'),
    ];
    h.fetch.mockResolvedValue({ items, nextCursor: null, current: null });
    render(<WispWorkersPanel threadId="t1" />);
    const rows = await screen.findAllByTestId('wisp-worker-row');
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.textContent).join('|')).not.toContain('concernA');
    expect(rows[0]!.querySelector('a')?.getAttribute('href')).toBe('/ai-agents/runs/1');
    expect(rows[0]!.textContent).toContain('checking disks');
    expect(rows[1]!.querySelector('a')).toBeNull();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Workers');
    expect(screen.getByText('All runs').closest('a')?.getAttribute('href')).toBe('/ai-agents/runs');
    expect(h.fetch).toHaveBeenCalledWith('t1', null, 100);
  });

  it('empty and error lines', async () => {
    const { unmount } = render(<WispWorkersPanel threadId="t1" />);
    expect(await screen.findByText('No specialists running.')).toBeTruthy();
    unmount();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.fetch.mockRejectedValue(new Error('boom'));
    render(<WispWorkersPanel threadId="t1" />);
    expect(await screen.findByTestId('wisp-workers-load-error')).toBeTruthy();
    expect(screen.queryByText('No specialists running.')).toBeNull();
    spy.mockRestore();
  });

  it('a specialist behind the newest activities is found, not reported as "No specialists running"', async () => {
    h.fetch.mockImplementation(async (_t: string, cursor: string | null) => (cursor === null
      ? { items: [mk('c', 'concern')], nextCursor: 'p2', current: null }
      : { items: [mk('older', 'specialist', { runStatus: 'running' })], nextCursor: 'p3', current: null }));
    render(<WispWorkersPanel threadId="t1" />);
    expect(await screen.findByText('older')).toBeTruthy();
    expect(screen.queryByTestId('wisp-workers-empty')).toBeNull();
    expect(h.fetch.mock.calls.map((c) => c[1])).toEqual([null, 'p2']); // stops once one is found
  });

  it('says how far it looked when older activities were not read', async () => {
    h.fetch.mockImplementation(async (_t: string, cursor: string | null) => ({
      items: [mk(`c-${cursor}-1`, 'concern'), mk(`c-${cursor}-2`, 'brief')], nextCursor: `${cursor ?? 'p'}+`, current: null,
    }));
    render(<WispWorkersPanel threadId="t1" />);
    expect((await screen.findByTestId('wisp-workers-empty')).textContent).toBe('No specialists in the last 6 activities.');
    expect(screen.queryByText('No specialists running.')).toBeNull();
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  it('says "No specialists running" once every activity was read', async () => {
    h.fetch.mockImplementation(async (_t: string, cursor: string | null) => ({ items: [mk(`c-${cursor}`, 'concern')], nextCursor: cursor ? null : 'p2', current: null }));
    render(<WispWorkersPanel threadId="t1" />);
    expect((await screen.findByTestId('wisp-workers-empty')).textContent).toBe('No specialists running.');
  });

  it('reads no further page once the panel is gone', async () => {
    let answer: (v: unknown) => void = () => {};
    h.fetch.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const { unmount } = render(<WispWorkersPanel threadId="t1" />);
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
    unmount();
    answer({ items: [mk('c', 'concern')], nextCursor: 'p2', current: null });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('refetches when refreshKey changes and ignores the stale response', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    h.fetch.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    h.fetch.mockResolvedValueOnce({ items: [mk('fresh', 'specialist')], nextCursor: null, current: null });
    const { rerender } = render(<WispWorkersPanel threadId="t1" refreshKey={0} />);
    rerender(<WispWorkersPanel threadId="t1" refreshKey={1} />);
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('fresh')).toBeTruthy();
    resolveFirst({ items: [mk('stale', 'specialist')], nextCursor: null, current: null });
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByText('stale')).toBeNull();
    expect(screen.getByText('fresh')).toBeTruthy();
  });

  describe('polling', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('refetches every 10s while a specialist is running, then stops when none are', async () => {
      vi.useFakeTimers();
      h.fetch.mockResolvedValueOnce({ items: [mk('w', 'specialist', { runStatus: 'running' })], nextCursor: null, current: null });
      h.fetch.mockResolvedValueOnce({ items: [mk('w', 'specialist', { runStatus: 'running' })], nextCursor: null, current: null });
      h.fetch.mockResolvedValue({ items: [mk('w', 'specialist', { runStatus: 'completed' })], nextCursor: null, current: null });
      render(<WispWorkersPanel threadId="t1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(h.fetch).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(h.fetch).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(h.fetch).toHaveBeenCalledTimes(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(h.fetch).toHaveBeenCalledTimes(3);
    });

    it('does not poll when nothing is queued or running (awaiting_approval is settled)', async () => {
      vi.useFakeTimers();
      h.fetch.mockResolvedValue({ items: [mk('w', 'specialist', { runStatus: 'awaiting_approval' })], nextCursor: null, current: null });
      render(<WispWorkersPanel threadId="t1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    // Otherwise a row the technician just approved from this card keeps saying "Awaiting approval".
    it('keeps refetching while a listed specialist still has a pending approval, and stops once it is decided', async () => {
      vi.useFakeTimers();
      h.fetch
        .mockResolvedValueOnce({ items: [mk('w', 'specialist', { runStatus: 'awaiting_approval', pendingApprovals: 1, pendingIntentId: 'i1' })], nextCursor: null, current: null })
        .mockResolvedValue({ items: [mk('w', 'specialist', { runStatus: 'awaiting_approval', pendingApprovals: 0, pendingIntentId: null })], nextCursor: null, current: null });
      render(<WispWorkersPanel threadId="t1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(h.fetch).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(h.fetch).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(h.fetch).toHaveBeenCalledTimes(2);
    });

    it('stops polling on unmount', async () => {
      vi.useFakeTimers();
      h.fetch.mockResolvedValue({ items: [mk('w', 'specialist', { runStatus: 'queued' })], nextCursor: null, current: null });
      const { unmount } = render(<WispWorkersPanel threadId="t1" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    // A run stays `awaiting_approval` after its steps resolve, so the raw status
    // told a technician something was waiting when their inbox was empty. The
    // label must not say "decided": expired or cancelled steps also reach 0.
    it('says nothing is waiting on approval when an approval-parked run has nothing pending', async () => {
      h.fetch.mockResolvedValue({
        items: [mk('w', 'specialist', { runStatus: 'awaiting_approval', pendingApprovals: 0, pendingIntentId: null })],
        nextCursor: null, current: null,
      });
      render(<WispWorkersPanel threadId="t1" />);
      const status = await screen.findByTestId('wisp-worker-status');
      expect(status.textContent).toBe('Nothing waiting on approval');
      expect(status.closest('a')).toBeNull();
    });

    it('links the status to the oldest pending approval while one is waiting', async () => {
      h.fetch.mockResolvedValue({
        items: [mk('w', 'specialist', { runStatus: 'awaiting_approval', pendingApprovals: 2, pendingIntentId: 'abc-123' })],
        nextCursor: null, current: null,
      });
      render(<WispWorkersPanel threadId="t1" />);
      const status = await screen.findByTestId('wisp-worker-status');
      expect(status.textContent).toBe('Awaiting approval');
      expect(status.closest('a')?.getAttribute('href')).toBe('/approvals#intent-abc-123');
    });

    it('shows a status label per row', async () => {
      h.fetch.mockResolvedValue({ items: [mk('w', 'specialist', { runStatus: 'awaiting_approval' })], nextCursor: null, current: null });
      render(<WispWorkersPanel threadId="t1" />);
      expect((await screen.findByTestId('wisp-worker-status')).textContent).toBe('Awaiting approval');
    });
  });
});
