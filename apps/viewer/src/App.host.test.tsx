import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { RemoteDesktopHost } from '@breeze/remote-desktop-ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  hosts: [] as unknown[],
  onError: null as ((msg: string) => void) | null,
  deepLink: null as ((event: { payload: string }) => void) | null,
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    label: 'session-1',
    listen: async (_event: string, cb: (event: { payload: string }) => void) => {
      mocks.deepLink = cb;
      return () => {};
    },
    close: async () => {},
  }),
}));
vi.mock('./lib/deepLink', () => ({
  parseDeepLink: (sessionId: string) => ({ mode: 'desktop', sessionId, connectCode: 'c', apiUrl: 'https://api.example.test' }),
}));
vi.mock('./components/UpdateIndicator', () => ({ default: () => null }));
vi.mock('./components/QuitConfirm', () => ({ QuitConfirm: () => null }));
vi.mock('@breeze/remote-desktop-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/remote-desktop-ui')>()),
  DesktopViewer: (props: { host: RemoteDesktopHost; onError: (msg: string) => void }) => {
    mocks.hosts.push(props.host);
    mocks.onError = props.onError;
    return null;
  },
}));

import App from './App';

// The host is an effect dependency in DesktopViewer: a new one per render
// would drop the session and connect again.
it('hands DesktopViewer the same host for the life of the window (#12355)', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => { root.render(<App />); });
  await act(async () => { mocks.deepLink!({ payload: 's1' }); });
  await act(async () => { mocks.onError!('boom'); });
  await act(async () => { mocks.deepLink!({ payload: 's2' }); });

  expect(mocks.hosts.length).toBeGreaterThanOrEqual(3);
  expect(mocks.hosts[0]).toMatchObject({ kind: 'tauri' });
  expect(new Set(mocks.hosts).size).toBe(1);
  act(() => root.unmount());
});
