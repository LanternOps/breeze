/** What the Devices page hands to **Schedule…** for "all matching": devices it never showed (#15666). Only the list and the network are replaced. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill } from '@/lib/flowPrefill';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import type { DeviceListViewProps } from './list/DeviceListView';
import { summary, uuid } from './list/deviceListTestKit';
import DevicesPage from './DevicesPage';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(async () => 'soft'),
}));
vi.mock('@/hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
const list = vi.hoisted(() => ({ props: null as unknown }));
vi.mock('./list/DeviceListView', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./list/DeviceListView')>()),
  DeviceListView: (props: unknown) => {
    list.props = props;
    return null;
  },
}));

const ORG = uuid(900);
const OTHER = uuid(901);
const SCRIPT = { id: 's1', name: 'Cleanup', language: 'powershell', category: 'General', osTypes: ['windows'], runAs: 'system', orgId: null };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let owners: Record<string, string>;
const asked = (part: string) => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url)).filter((url) => url.includes(part));

beforeEach(() => {
  sessionStorage.clear();
  vi.mocked(navigateTo).mockClear();
  window.history.replaceState(null, '', '/devices');
  owners = { [uuid(1)]: ORG, [uuid(2)]: ORG };
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (url: string) => {
    if (url.startsWith('/devices/options?')) {
      const search = new URLSearchParams(url.split('?')[1]);
      const ids = (search.get('includeIds') ?? '').split(',').filter((id) => owners[id] === search.get('orgId'));
      return json({ data: ids.map((id) => ({ id, hostname: 'found-2', displayName: null, siteId: 'site-1' })) });
    }
    if (url.startsWith('/scripts')) return json({ data: [SCRIPT] });
    return json({ data: [] });
  });
  // The list is asked for one organization, so the page gives that one to devices nobody saw.
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, organizations: [{ id: ORG, name: 'Acme' }], organizationsLoaded: true, error: null } as never);
  useAuthStore.setState({ user: { id: 'user-1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } } as never);
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: true }, loaded: true, load: async () => {} }));
});

async function pressScheduleOnAllMatching() {
  render(<DevicesPage />);
  await waitFor(() => expect(list.props).not.toBeNull());
  await act(async () => {
    await (list.props as DeviceListViewProps).onMatchingTargets!('run-script', {
      deviceIds: [uuid(1), uuid(2)], knownRows: [summary(1, { orgId: ORG })],
    } as never);
  });
  const button = await screen.findByTestId('script-picker-schedule-s1');
  await act(async () => { fireEvent.click(button); });
}

it('reads the organization and the name of a device that the page never showed', async () => {
  await pressScheduleOnAllMatching();
  await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
  const [read, ...more] = asked('/devices/options?').filter((url) => url.includes('includeIds'));
  expect(more).toEqual([]);
  expect(new URLSearchParams(read!.split('?')[1]).get('includeIds')).toBe(uuid(2));
  const key = flowPrefillKeyOf(vi.mocked(navigateTo).mock.calls[0]![0].split('#')[1]!)!;
  expect(readFlowPrefill(key, 'user-1')!.prefill).toMatchObject({
    owner: { scope: 'organization', orgId: ORG },
    target: { type: 'devices', items: [{ id: uuid(1), name: 'host-1' }, { id: uuid(2), name: 'found-2' }] },
  });
  expect(asked('/execute')).toEqual([]);
});

it('opens nothing when that device is in another organization than the list', async () => {
  owners[uuid(2)] = OTHER;
  await pressScheduleOnAllMatching();
  expect(await screen.findByText(/^Some devices belong to another organization/)).toBeInTheDocument();
  expect(navigateTo).not.toHaveBeenCalled();
  expect(Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX))).toEqual([]);
});
