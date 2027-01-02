/**
 * AuthNavigator on the real native stack: the library's own navigator, its
 * StackRouter and a NavigationContainer, drawn by the real React. Only the
 * native view is replaced; it draws the page that is on top, as the phone does.
 *
 * Whether React keeps a navigator or makes a new one, and what the router then
 * opens, cannot be seen with a string in the navigator's place.
 */
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  serverUrl: null as string | null,
  mfaChallenge: null as { tempToken: string } | null,
  redraw: new Set<() => void>(),
  page: '',
  server: null as { initialUrl: string | null; onSelected: () => void } | null,
}));

vi.mock('react-native', () => ({ View: () => null }));
vi.mock('@react-navigation/native-stack', async () => {
  const require = createRequire(import.meta.url);
  const library = require.resolve('@react-navigation/native-stack');
  // The library imports react-native in two places; neither decides anything here.
  const core = pathToFileURL(
    createRequire(require.resolve('@react-navigation/native')).resolve('@react-navigation/core'),
  ).href;
  const view = `data:text/javascript,${encodeURIComponent(
    'export const NativeStackView = ({ state, descriptors }) => descriptors[state.routes[state.index].key].render();',
  )}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@react-navigation/native') return { url: core, shortCircuit: true };
      if (/views\/NativeStackView(\.js)?$/.test(specifier)) return { url: view, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    return await import(
      /* @vite-ignore */ new URL('./navigators/createNativeStackNavigator.js', pathToFileURL(library)).href
    );
  } finally {
    hooks.deregister();
  }
});
vi.mock('../screens/auth/LoginScreen', () => ({
  LoginScreen: () => {
    h.page = 'Login';
    return null;
  },
}));
vi.mock('../screens/auth/MfaChallengeScreen', () => ({
  MfaChallengeScreen: () => {
    h.page = 'MfaChallenge';
    return null;
  },
}));
vi.mock('../screens/auth/ServerSelectScreen', () => ({
  ServerSelectScreen: (props: NonNullable<typeof h.server>) => {
    h.page = 'ServerSelect';
    h.server = props;
    return null;
  },
}));
vi.mock('../services/serverConfig', () => ({ getServerUrl: async () => h.serverUrl }));
vi.mock('../store', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useAppSelector: (select: (state: unknown) => unknown) =>
      useSyncExternalStore(
        (redraw) => {
          h.redraw.add(redraw);
          return () => h.redraw.delete(redraw);
        },
        () => select({ auth: { mfaChallenge: h.mfaChallenge } }),
      ),
  };
});
vi.mock('../components/Spinner', () => ({ Spinner: () => null }));
vi.mock('../theme', () => ({ palette: { dark: {}, brand: {} }, fontFamily: {} }));

import { AuthNavigator } from './AuthNavigator';

const require = createRequire(import.meta.url);
const { BaseNavigationContainer } = (await import(
  /* @vite-ignore */ pathToFileURL(
    createRequire(require.resolve('@react-navigation/native')).resolve('@react-navigation/core'),
  ).href
)) as { BaseNavigationContainer: ComponentType<{ children: ReactNode }> };
// Expo brings react-dom. The pages above draw nothing, so it needs no DOM
// beyond a place to start from.
const { createRoot } = createRequire(require.resolve('expo/package.json'))('react-dom/client') as {
  createRoot: (at: unknown) => { render: (what: ReactNode) => void; unmount: () => void };
};

let root: ReturnType<typeof createRoot>;
const setChallenge = (next: typeof h.mfaChallenge) =>
  act(async () => {
    h.mfaChallenge = next;
    h.redraw.forEach((redraw) => redraw());
  });

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('HTMLIFrameElement', class {});
  const document = { nodeType: 9, addEventListener: () => undefined, activeElement: null };
  vi.stubGlobal('document', document);
  Object.assign(h, { serverUrl: null, mfaChallenge: null, page: '', server: null });
  root = createRoot({
    nodeType: 1, tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: document, addEventListener: () => undefined, textContent: '',
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const open = () =>
  act(async () => root.render(createElement(BaseNavigationContainer, null, createElement(AuthNavigator))));

it('a new phone: once a server is chosen, leaving the second factor opens the sign-in, each time', async () => {
  await open();
  expect(h.page).toBe('ServerSelect');
  await act(async () => h.server!.onSelected());
  expect(h.page).toBe('Login');

  // Both ways out, "timed out" and "a different account", take the challenge away.
  for (const tempToken of ['first', 'second']) {
    await setChallenge({ tempToken });
    expect(h.page).toBe('MfaChallenge');
    await setChallenge(null);
    expect(h.page).toBe('Login');
  }
});

it('a phone that knows its server goes from the second factor back to the sign-in', async () => {
  h.serverUrl = 'https://rmm.example.com';
  await open();
  expect(h.page).toBe('Login');
  await setChallenge({ tempToken: 'first' });
  expect(h.page).toBe('MfaChallenge');
  await setChallenge(null);
  expect(h.page).toBe('Login');
});
