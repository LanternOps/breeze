import { expect, it, vi } from 'vitest';
import { registerPushToken } from './api';

const fetchWithTimeout = vi.fn();
vi.mock('expo-secure-store', () => ({ getItemAsync: async () => null }));
vi.mock('@sentry/react-native', () => ({ captureMessage: vi.fn() }));
vi.mock('./serverConfig', () => ({ getServerUrl: async () => 'https://api.example.test' }));
vi.mock('./installationId', () => ({ getOrCreateInstallationId: async () => 'install-1' }));
vi.mock('./csrfToken', () => ({
  applyCsrfSignal: vi.fn(), readCsrfCookie: vi.fn(), getCsrfHeaderValue: async () => 'csrf',
}));
vi.mock('./fetchWithTimeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));

it('posts the exact registration body with and without a version', async () => {
  fetchWithTimeout.mockImplementation(async () => new Response('{}'));
  await registerPushToken('t', 'ios', '1.0.8');
  await registerPushToken('t', 'ios');
  expect(fetchWithTimeout.mock.calls.map(([, options]) => ({
    method: options.method, body: JSON.parse(options.body),
  }))).toStrictEqual([
    { method: 'POST', body: { token: 't', platform: 'ios', appVersion: '1.0.8' } },
    { method: 'POST', body: { token: 't', platform: 'ios' } },
  ]);
});
