import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  serverUrl: null as string | null,
  auth: { mfaChallenge: null } as { mfaChallenge: unknown; signInEmail?: string | null },
}));
vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('../screens/tickets/miniReact.testkit')).reactHooks,
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@react-navigation/native-stack', () => ({
  createNativeStackNavigator: () => ({ Navigator: 'Navigator', Screen: 'Screen' }),
}));
vi.mock('../screens/auth/LoginScreen', () => ({ LoginScreen: 'LoginScreen' }));
vi.mock('../screens/auth/MfaChallengeScreen', () => ({ MfaChallengeScreen: 'MfaChallengeScreen' }));
vi.mock('../screens/auth/ServerSelectScreen', () => ({ ServerSelectScreen: 'ServerSelectScreen' }));
vi.mock('../services/serverConfig', () => ({ getServerUrl: async () => h.serverUrl }));
vi.mock('../store', () => ({
  useAppSelector: (select: (state: unknown) => unknown) => select({ auth: h.auth }),
}));
vi.mock('../components/Spinner', () => ({ Spinner: 'Spinner' }));
vi.mock('../theme', () => ({
  palette: { dark: {}, brand: {} },
  fontFamily: {},
}));

import { all, draw, mount, settle, unmount } from '../screens/tickets/miniReact.testkit';
import { AuthNavigator } from './AuthNavigator';

const firstPage = () => all().find((n) => n.type === 'Navigator')?.props.initialRouteName;

beforeEach(() => {
  h.serverUrl = null;
  h.auth = { mfaChallenge: null };
});
afterEach(unmount);

describe('AuthNavigator', () => {
  it('asks for the server on a new phone, and for the sign-in once a server is known', async () => {
    mount(AuthNavigator);
    await settle();
    expect(firstPage()).toBe('ServerSelect');
    unmount();

    h.serverUrl = 'https://rmm.example.com';
    mount(AuthNavigator);
    await settle();
    expect(firstPage()).toBe('Login');
  });

  it.each([
    ['the second factor timed out', 'tech@example.com'],
    ['the person wants another account', null],
  ])('goes back to the sign-in page when %s during the very first sign-in', async (_why, signInEmail) => {
    // No server was stored when the navigator was mounted.
    mount(AuthNavigator);
    await settle();
    const page = all().find((n) => n.props.name === 'ServerSelect')!;
    const replace = vi.fn();
    page.props.children({ navigation: { replace }, route: {} }).props.onSelected();
    draw();
    expect(replace).toHaveBeenCalledWith('Login');

    h.auth = { mfaChallenge: { tempToken: 't' } };
    draw();
    expect(firstPage()).toBeUndefined();

    h.auth = { mfaChallenge: null, signInEmail };
    draw();
    expect(firstPage()).toBe('Login');
  });
});
