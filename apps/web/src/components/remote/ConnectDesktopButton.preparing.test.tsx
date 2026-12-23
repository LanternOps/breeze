import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectDesktopButton from './ConnectDesktopButton';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [{ resource: 'remote', action: 'access' }], can: () => true }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

function answer({ create = json({ id: 's-1' }), poll = json({ status: 'pending' }) }: { create?: Response | Promise<Response>; poll?: Response } = {}) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/devices/d-1') return json({ desktopAccess: null });
    if (url === '/remote/sessions') return create;
    if (url === '/remote/sessions/s-1/desktop-connect-code') return json({ code: 'c' });
    if (url === '/remote/sessions/s-1') return poll;
    throw new Error(`unexpected request ${url}`);
  });
}
const urls = () => fetchMock.mock.calls.map(([url]) => url);
const click = () => fireEvent.click(screen.getByRole(/* full size and compact */ screen.queryByRole('menuitem') ? 'menuitem' : 'button', { name: /connect desktop/i }));

describe('ConnectDesktopButton tells its owner that it prepares a connect', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['started', json({ id: 's-1' })],
    ['refused', json({ error: 'no' }, 500)],
    ['without a session of the console', json({ error: 'expired' }, 401)],
  ])('from the click until it is %s', async (_case, create) => {
    const created = Promise.withResolvers<Response>();
    answer({ create: created.promise });
    const told = vi.fn();
    render(<ConnectDesktopButton deviceId="d-1" onPreparingChange={told} />);
    expect(told).not.toHaveBeenCalled();
    click();
    await waitFor(() => expect(urls()).toContain('/remote/sessions'));
    expect(told.mock.calls).toEqual([[true]]);
    await act(async () => created.resolve(create));
    await waitFor(() => expect(told.mock.calls).toEqual([[true], [false]]));
  });

  it('also when it has gone meanwhile: the connect goes on, and its end is told', async () => {
    const created = Promise.withResolvers<Response>();
    answer({ create: created.promise });
    const told = vi.fn();
    const { unmount } = render(<ConnectDesktopButton deviceId="d-1" compact onPreparingChange={told} />);
    click();
    await waitFor(() => expect(urls()).toContain('/remote/sessions'));
    unmount();
    await act(async () => created.resolve(json({ id: 's-1' })));
    await waitFor(() => expect(told.mock.calls).toEqual([[true], [false]]));
    expect(urls()).toContain('/remote/sessions/s-1/desktop-connect-code');
  });

  it('without an owner that listens, the note about the viewer goes by itself as before', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    answer();
    render(<ConnectDesktopButton deviceId="d-1" />);
    click();
    await waitFor(() => expect(urls()).toContain('/remote/sessions/s-1/desktop-connect-code'));
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(screen.getByText(/viewer didn't open/i)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.queryByText(/viewer didn't open/i)).toBeNull();
  });
});
