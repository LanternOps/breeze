import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SessionPickerModal from './SessionPickerModal';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const SESSIONS = {
  data: {
    deviceId: 'dev-1',
    sessions: [
      { sessionId: 1, username: 'console-user', state: 'active', type: 'console', helperConnected: false, idleMinutes: 2 },
      { sessionId: 3, username: 'alice', state: 'active', type: 'rdp', helperConnected: true, idleMinutes: null },
      { sessionId: 5, username: 'bob', state: 'disconnected', type: 'rdp', helperConnected: false, idleMinutes: 480 },
    ],
  },
};

describe('SessionPickerModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(SESSIONS));
  });

  it('lists live sessions and disables disconnected rows for desktop', async () => {
    const onSelect = vi.fn();
    render(<SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={onSelect} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('session-picker-row-3')).toBeDefined());
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/dev-1/sessions/live');

    expect((screen.getByTestId('session-picker-row-5') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('session-picker-row-5'));
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('session-picker-row-3'));
    expect(onSelect).toHaveBeenCalledWith(3);
  });

  it('keeps disconnected rows selectable for scripts', async () => {
    const onSelect = vi.fn();
    render(<SessionPickerModal isOpen deviceId="dev-1" purpose="script" onSelect={onSelect} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('session-picker-row-5')).toBeDefined());
    fireEvent.click(screen.getByTestId('session-picker-row-5'));
    expect(onSelect).toHaveBeenCalledWith(5);
  });

  describe('sign-in screen choice (#13072)', () => {
    const withSessions = (sessions: unknown[]) =>
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: { deviceId: 'dev-1', sessions } }));

    it('offers the sign-in screen on an empty desktop list and connects with no session id', async () => {
      withSessions([]);
      const onSelect = vi.fn();
      const onSelectSignInScreen = vi.fn();
      const onClose = vi.fn();
      render(
        <SessionPickerModal
          isOpen
          deviceId="dev-1"
          purpose="desktop"
          onSelect={onSelect}
          onSelectSignInScreen={onSelectSignInScreen}
          onClose={onClose}
        />
      );

      const choice = await screen.findByTestId('session-picker-signin-screen');
      expect(choice.textContent).toContain('Sign-in screen (console)');
      fireEvent.click(choice);
      expect(onSelectSignInScreen).toHaveBeenCalledTimes(1);
      expect(onSelectSignInScreen).toHaveBeenCalledWith();
      expect(onSelect).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });

    it('offers the sign-in screen when only RDP sessions are listed', async () => {
      withSessions([
        { sessionId: 3, username: 'alice', state: 'active', type: 'rdp', helperConnected: true, idleMinutes: null },
      ]);
      render(
        <SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onSelectSignInScreen={vi.fn()} onClose={vi.fn()} />
      );
      await waitFor(() => expect(screen.getByTestId('session-picker-row-3')).toBeDefined());
      expect(screen.queryByTestId('session-picker-signin-screen')).not.toBeNull();
    });

    it('offers the sign-in screen when the only console-typed session is disconnected', async () => {
      withSessions([
        { sessionId: 2, username: 'bob', state: 'disconnected', type: 'console', helperConnected: false, idleMinutes: 30 },
      ]);
      render(
        <SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onSelectSignInScreen={vi.fn()} onClose={vi.fn()} />
      );
      await waitFor(() => expect(screen.getByTestId('session-picker-row-2')).toBeDefined());
      expect(screen.queryByTestId('session-picker-signin-screen')).not.toBeNull();
    });

    it('does not offer it when a console session is listed', async () => {
      render(
        <SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onSelectSignInScreen={vi.fn()} onClose={vi.fn()} />
      );
      await waitFor(() => expect(screen.getByTestId('session-picker-row-1')).toBeDefined());
      expect(screen.queryByTestId('session-picker-signin-screen')).toBeNull();
    });

    it('does not offer it while the session list is still loading', async () => {
      let resolveFetch: (r: Response) => void = () => {};
      fetchWithAuthMock.mockReturnValue(new Promise<Response>((resolve) => { resolveFetch = resolve; }));
      render(
        <SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onSelectSignInScreen={vi.fn()} onClose={vi.fn()} />
      );
      await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
      expect(screen.queryByTestId('session-picker-signin-screen')).toBeNull();

      resolveFetch(makeJsonResponse({ data: { deviceId: 'dev-1', sessions: [] } }));
      await waitFor(() => expect(screen.queryByTestId('session-picker-signin-screen')).not.toBeNull());
    });

    describe('sign-in console row from the agent (#13072)', () => {
      const SIGN_IN_ROW = { sessionId: 2, username: '', state: 'active', type: 'console', signInScreen: true, helperConnected: false, idleMinutes: null };

      it('labels the row for desktop, keeps it selectable, and shows no duplicate fallback', async () => {
        withSessions([SIGN_IN_ROW]);
        const onSelect = vi.fn();
        render(
          <SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={onSelect} onSelectSignInScreen={vi.fn()} onClose={vi.fn()} />
        );
        const row = await screen.findByTestId('session-picker-row-2');
        expect(row.textContent).toContain('Sign-in screen (console)');
        expect((row as HTMLButtonElement).disabled).toBe(false);
        expect(screen.queryByTestId('session-picker-signin-screen')).toBeNull();
        expect(screen.getAllByText('Sign-in screen (console)')).toHaveLength(1);
        fireEvent.click(row);
        expect(onSelect).toHaveBeenCalledWith(2);
      });

      it('is not listed for script', async () => {
        withSessions([SIGN_IN_ROW]);
        render(<SessionPickerModal isOpen deviceId="dev-1" purpose="script" onSelect={vi.fn()} onClose={vi.fn()} />);
        await waitFor(() => expect(screen.getByTestId('session-picker-empty')).toBeDefined());
        expect(screen.queryByTestId('session-picker-row-2')).toBeNull();
      });

      it('replaces the session line with the hint, and script keeps ordinary rows in a mixed list', async () => {
        const USER_ROW = { sessionId: 1, username: 'console-user', state: 'active', type: 'console', helperConnected: false, idleMinutes: 2 };
        withSessions([SIGN_IN_ROW, USER_ROW]);
        const { unmount } = render(
          <SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onClose={vi.fn()} />
        );
        const row = await screen.findByTestId('session-picker-row-2');
        expect(row.textContent).not.toContain('Session 2');
        expect(screen.getByTestId('session-picker-row-1').textContent).toContain('console-user');
        unmount();

        render(<SessionPickerModal isOpen deviceId="dev-1" purpose="script" onSelect={vi.fn()} onClose={vi.fn()} />);
        await screen.findByTestId('session-picker-row-1');
        expect(screen.queryByTestId('session-picker-row-2')).toBeNull();
        expect(screen.queryByTestId('session-picker-empty')).toBeNull();
      });

      it('leaves an ordinary console row with a user unchanged', async () => {
        withSessions([{ sessionId: 1, username: 'console-user', state: 'active', type: 'console', helperConnected: false, idleMinutes: 2 }]);
        render(
          <SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onSelectSignInScreen={vi.fn()} onClose={vi.fn()} />
        );
        const row = await screen.findByTestId('session-picker-row-1');
        expect(row.textContent).toContain('console-user');
        expect(row.textContent).not.toContain('Sign-in screen');
      });
    });

    it('does not offer it when the caller does not wire the sign-in callback', async () => {
      withSessions([]);
      render(<SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onClose={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('session-picker-empty')).toBeDefined());
      expect(screen.queryByTestId('session-picker-signin-screen')).toBeNull();
    });

    it('does not offer it for the script purpose, even on an empty list', async () => {
      withSessions([]);
      render(
        <SessionPickerModal isOpen deviceId="dev-1" purpose="script" onSelect={vi.fn()} onSelectSignInScreen={vi.fn()} onClose={vi.fn()} />
      );
      await waitFor(() => expect(screen.getByTestId('session-picker-empty')).toBeDefined());
      expect(screen.queryByTestId('session-picker-signin-screen')).toBeNull();
    });

    it('does not offer it when the session list fails to load', async () => {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'agent offline' }, false, 502));
      render(
        <SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onSelectSignInScreen={vi.fn()} onClose={vi.fn()} />
      );
      await waitFor(() => expect(screen.getByTestId('session-picker-error')).toBeDefined());
      expect(screen.queryByTestId('session-picker-signin-screen')).toBeNull();
    });
  });

  it('shows the error state when the probe fails', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'agent offline' }, false, 502));
    render(<SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('session-picker-error')).toBeDefined());
  });
});

describe('SessionPickerModal: names', () => {
  it('names the button that closes it', async () => {
    const onClose = vi.fn();
    render(<SessionPickerModal isOpen deviceId="dev-1" purpose="desktop" onSelect={vi.fn()} onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
