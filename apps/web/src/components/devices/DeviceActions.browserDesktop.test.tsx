/**
 * On a phone Connect Desktop is an item of the record's one menu (#14902), and
 * so is what it offers beside its main action: Open in browser (#12361).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import DeviceActions from './DeviceActions';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useSharedPreflight } from '@/lib/remoteDesktop/sharedPreflight';

const h = vi.hoisted(() => ({ start: vi.fn(), remote: true }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { tokens: null; user: undefined }) => unknown) => select({ tokens: null, user: undefined }),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string) => resource !== 'remote' || h.remote }),
}));
vi.mock('@/lib/remoteDesktop/sharedPreflight', async () => {
  const { create } = await import('zustand');
  return { useSharedPreflight: create(() => ({ state: 'pending' })), startSharedPreflight: h.start };
});

const record = {
  id: 'dev-1', hostname: 'ws-01', os: 'windows', osVersion: '11', status: 'online', cpuPercent: 1, ramPercent: 1, lastSeen: '', orgId: 'org-1',
  orgName: 'Org', siteId: 'site-1', siteName: 'HQ', agentVersion: '1.0.0', tags: [], remoteAccessDefaultProviderId: null, noDefaultRemoteTool: true,
} as Device;
const TAB = ['/remote/desktop/dev-1', '_blank', 'noopener,noreferrer'];

let openSpy: ReturnType<typeof vi.spyOn>;
const flag = (on: boolean) => useFeaturesStore.setState({
  features: { ...useFeaturesStore.getInitialState().features, browserDesktop: on }, loaded: true, configOk: true,
});
const platform = (value: string) => vi.spyOn(navigator, 'platform', 'get').mockReturnValue(value);
const mount = (device: Partial<Device> = {}) => render(<DeviceActions device={{ ...record, ...device }} />);
const openMenu = () => fireEvent.click(screen.getByTestId('device-actions-menu'));
const connect = () => document.querySelector<HTMLElement>('[role="menuitem"][data-device-action="connect-desktop"]')!;
const entry = (kind: 'browser' | 'builtin') => screen.queryByTestId(`connect-desktop-tool-${kind}`);

beforeEach(() => {
  h.remote = true;
  h.start.mockReset();
  useSharedPreflight.setState({ state: 'pending' });
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({}));
  vi.stubGlobal('matchMedia', (media: string) => ({ matches: media.includes('max-width'), media, addEventListener() {}, removeEventListener() {} }));
  openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
  platform('Win32');
  flag(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('Open in browser comes right after Connect Desktop and opens the tab inside the tap', () => {
  mount();
  openMenu();
  expect(connect().nextElementSibling).toBe(entry('browser'));
  expect(entry('browser')).toHaveTextContent('Open in browser');
  const before = vi.mocked(fetchWithAuth).mock.calls.length;
  fireEvent.click(entry('browser')!, { detail: 1 });
  expect(openSpy.mock.calls).toEqual([TAB]);
  expect(vi.mocked(fetchWithAuth).mock.calls).toHaveLength(before);
  expect(screen.queryByRole('menu')).not.toBeInTheDocument();
});

it('on Linux Connect Desktop opens the tab, says so, and the built-in viewer comes after it', async () => {
  platform('Linux x86_64');
  mount();
  openMenu();
  expect(connect()).toHaveTextContent('Connect in the browser');
  expect(entry('browser')).toBeNull();
  expect(connect().nextElementSibling).toBe(entry('builtin'));
  fireEvent.click(connect(), { detail: 1 });
  expect(openSpy.mock.calls).toEqual([TAB]);
  openMenu();
  fireEvent.click(entry('builtin')!, { detail: 1 });
  await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.length).toBeGreaterThan(0));
  expect(openSpy).toHaveBeenCalledTimes(1);
});

it('on Linux a default tool stays the main action', () => {
  platform('Linux x86_64');
  mount({ noDefaultRemoteTool: false });
  openMenu();
  expect(connect()).not.toHaveTextContent('Connect in the browser');
  fireEvent.click(connect(), { detail: 1 });
  expect(openSpy).not.toHaveBeenCalled();
});

it('starts the media check when the menu is reached, not when drawn, and says why the browser cannot', () => {
  mount();
  expect(h.start).not.toHaveBeenCalled();
  fireEvent.pointerEnter(screen.getByTestId('device-actions-menu'));
  openMenu();
  expect(h.start).toHaveBeenCalled();
  act(() => useSharedPreflight.setState({ state: 'unsupported' }));
  expect(entry('browser')).toHaveAttribute('aria-disabled', 'true');
  expect(entry('browser')).toHaveTextContent("This browser can't show the remote desktop.");
  fireEvent.click(entry('browser')!, { detail: 1 });
  expect(openSpy).not.toHaveBeenCalled();
});

it.each([
  ['the flag is off', () => flag(false), {}],
  ['the device is offline', () => {}, { status: 'offline' }],
  ['the device has no screen', () => {}, { isHeadless: true }],
  ['remote access is not granted', () => { h.remote = false; }, {}],
] as const)('no such entry, and no check, when %s', (_, set, device) => {
  platform('Linux x86_64');
  set();
  mount(device as Partial<Device>);
  openMenu();
  fireEvent.pointerEnter(screen.getByTestId('device-actions-menu'));
  expect(entry('browser')).toBeNull();
  expect(entry('builtin')).toBeNull();
  expect(connect()).not.toHaveTextContent('Connect in the browser');
  fireEvent.click(connect(), { detail: 1 });
  expect(openSpy).not.toHaveBeenCalled();
  expect(h.start).not.toHaveBeenCalled();
});
