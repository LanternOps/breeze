/** Back from the flow editor shows the drawer of an application with its ticks (#14905), as the Devices list does (#15675). */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flowPrefillKeyOf, readFlowPrefill, readListSelection } from '@/lib/flowPrefill';
import { returnAddress } from '@/lib/listReturn';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import ApplicationDevicesDrawer from './ApplicationDevicesDrawer';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(async () => 'soft'),
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));

const LIST = 'software-app-devices-list';
const SCRIPT = { id: 's1', name: 'Cleanup', language: 'powershell', category: 'General', osTypes: ['windows'], runAs: 'system', orgId: null };
const onClose = vi.fn();
const show = (softwareName = 'Chrome') => render(<ApplicationDevicesDrawer softwareName={softwareName} vendor="Google LLC" onClose={onClose} />);
const box = (n: number) => screen.findByTestId(`${LIST}-table-select-agent:${uuid(n)}`);
const count = () => screen.queryByTestId(`${LIST}-bulk-count`)?.textContent ?? null;
const address = () => window.location.pathname + window.location.hash;
const schedule = async () => {
  await act(async () => { fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-run-script`)); });
  const button = await screen.findByTestId('script-picker-schedule-s1');
  await act(async () => { fireEvent.click(button); });
  await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
  return flowPrefillKeyOf(String(vi.mocked(navigateTo).mock.calls[0]![0]).split('#')[1]!)!;
};
/** The page goes and comes back with this address: what Back does. */
const back = async (to = address()) => {
  cleanup();
  window.history.replaceState(null, '', to);
  show();
  await box(1);
};

beforeEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  onClose.mockReset();
  vi.mocked(navigateTo).mockReset().mockResolvedValue('soft');
  window.history.replaceState(null, '', '/software-inventory#inventory&app=Chrome&vendor=Google%20LLC');
  serveDeviceList(
    vi.mocked(fetchWithAuth) as never,
    () => ({ rows: [1, 2, 3].map((n) => summary(n, { orgId: uuid(900), projections: { software: { installed: true, versions: ['1.0'], lastSeen: null } } })), total: 3 }),
    (url) => json({ data: url.startsWith('/scripts') ? [SCRIPT] : [] }),
  );
  useOrgStore.setState({ currentOrgId: uuid(900), allOrgs: false, organizations: [{ id: uuid(900), name: 'Acme' }], organizationsLoaded: true, error: null } as never);
  useAuthStore.setState({ user: { id: 'user-1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } } as never);
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: true }, loaded: true, load: async () => {} }));
});

describe('Back from the flow editor to the devices of an application', () => {
  it.each([['/software-inventory'], ['/software-policies']])('ticks the devices again on %s, by Back and by the link of the editor', async (path) => {
    window.history.replaceState(null, '', `${path}#inventory&app=Chrome&vendor=Google%20LLC`);
    show();
    fireEvent.click(await box(1));
    fireEvent.click(await box(3));
    const key = await schedule();
    expect(address()).toContain(`${path}#inventory&app=Chrome&vendor=Google%20LLC&`);
    expect(flowPrefillKeyOf(window.location.hash)).toBe(key);
    await back();
    await waitFor(() => expect(count()).toBe('2 selected'));
    expect(await box(1)).toBeChecked();
    expect(await box(2)).not.toBeChecked();
    expect(await box(3)).toBeChecked();
    await back(returnAddress(readFlowPrefill(key, 'user-1')!.prefill.from, key));
    await waitFor(() => expect(count()).toBe('2 selected'));
  });

  it('does not tick them for another application, nor after the person closed the drawer', async () => {
    show();
    fireEvent.click(await box(1));
    const key = await schedule();
    cleanup();
    show('Firefox');
    await box(1);
    await act(async () => {});
    expect(count()).toBeNull();
    await back();
    await waitFor(() => expect(count()).toBe('1 selected'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(address()).not.toContain('from=');
    expect(readListSelection(key, 'user-1')).toBeNull();
    await back();
    expect(count()).toBeNull();
  });

  it('does not tick again what was unticked', async () => {
    show();
    fireEvent.click(await box(1));
    await schedule();
    await back();
    await waitFor(() => expect(count()).toBe('1 selected'));
    fireEvent.click(await box(1));
    expect(address()).not.toContain('from=');
    await back();
    expect(count()).toBeNull();
  });
});
