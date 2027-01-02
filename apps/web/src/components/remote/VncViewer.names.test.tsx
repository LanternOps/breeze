import { act, render, screen, waitFor } from '@testing-library/react';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import VncViewer from './VncViewer';

/** Stands in for noVNC: keeps the listeners, so that a test can ask for the login. A class and no mock function, which `restoreMocks` would empty. */
const listeners = vi.hoisted(() => new Map<string, (event: { detail: unknown }) => void>());
vi.mock('@/lib/novnc', () => ({
  RFB: class {
    addEventListener(type: string, listener: (event: { detail: unknown }) => void) { listeners.set(type, listener); }
    disconnect() {}
  },
}));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('WebSocket', class { addEventListener() {} close() {} });
afterAll(() => vi.unstubAllGlobals());

async function askFor(types: string[]) {
  render(<VncViewer wsUrl="wss://remote.example.com/ws" tunnelId="tunnel-1" onDisconnect={() => {}} />);
  await waitFor(() => expect(listeners.has('credentialsrequired')).toBe(true));
  act(() => listeners.get('credentialsrequired')!({ detail: { types } }));
}

describe('VncViewer: the names of the login fields', () => {
  beforeEach(() => {
    listeners.clear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
  });

  it('names the user and the password of a Mac', async () => {
    await askFor(['username', 'password']);
    expect(screen.getByLabelText('macOS username')).toHaveAttribute('autocomplete', 'username');
    expect(screen.getByLabelText('Mac Password')).toHaveAttribute('type', 'password');
  });

  it('names the password when no user is asked for', async () => {
    await askFor(['password']);
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password');
  });
});
