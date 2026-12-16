import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DevicesPage from './DevicesPage';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllDevices, fetchAllNetworkDevices, fetchAllManualAssets } from '../../lib/devicesFetch';
import { executeScript } from '../../services/deviceActions';

// #13076 — the Devices list's row-menu and bulk-bar Run Script share the
// device page's ScriptPickerModal, which submitted `runAs: 'system'` for every
// script. DevicesPage.test.tsx stubs the picker out; this suite mounts the
// REAL one, because the defect lived inside it.

// The old list (`#list=classic`, kept for one release by #13852 W3a4): these
// cases drive it. W3b removes the old list and ports or drops them.
vi.mock('./list/classicList', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./list/classicList')>()),
  useClassicDeviceList: () => ({ classic: true, showClassic: () => {}, showNew: () => {} }),
}));

vi.mock('@/lib/featureFlags', () => ({
  ENABLE_NETWORK_DEVICES_IN_LIST: false,
  ENABLE_ENDPOINT_AV_FEATURES: false,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../../lib/devicesFetch', () => ({
  fetchAllDevices: vi.fn(),
  fetchAllNetworkDevices: vi.fn(),
  fetchAllManualAssets: vi.fn(),
}));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ subscribe: vi.fn() }),
}));
vi.mock('../../services/deviceActions', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/deviceActions')>(),
  executeScript: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: vi.fn(async () => {}) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const orgStoreState = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  currentPartnerId: null as string | null,
  allOrgs: true,
  lastOrgId: null as string | null,
  organizations: [] as Array<{ id: string; name: string }>,
  organizationsLoaded: true,
  error: null as string | null,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(
    (selector?: (s: typeof orgStoreState) => unknown) => (selector ? selector(orgStoreState) : orgStoreState),
    { getState: () => orgStoreState }
  ),
}));
vi.mock('./filterUrl', () => ({
  decodeFilterFromHash: vi.fn(() => null),
  writeFilterToHash: vi.fn(),
  isFiltersV2Enabled: vi.fn(() => true),
}));

// Presentational children — not under test. The DeviceList stub re-emits the
// two script entry points: the bulk bar (`onBulkAction`) and the row menu
// (`onAction`), exactly as the real list hands them up.
vi.mock('./AddDeviceModal', () => ({ default: () => null }));
vi.mock('./AddNetworkAssetModal', () => ({ default: () => null }));
vi.mock('../filters/DeviceFilterBar', () => ({ DeviceFilterBar: () => null }));
vi.mock('./DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));
vi.mock('../shared/ProgressBar', () => ({ default: () => null }));
vi.mock('./DeviceCard', () => ({ default: () => null }));
type StubDevice = { id: string };
vi.mock('./DeviceList', () => ({
  default: ({ devices, onBulkAction, onAction }: {
    devices: StubDevice[];
    onBulkAction?: (action: string, devices: StubDevice[]) => void;
    onAction?: (action: string, device: StubDevice) => void;
  }) => (
    <div data-testid="device-list" data-device-count={devices.length}>
      <button type="button" data-testid="bulk-run-script" onClick={() => onBulkAction?.('run-script', devices)}>
        bulk run script
      </button>
      {devices.map(d => (
        <button key={d.id} type="button" data-testid={`row-run-script-${d.id}`} onClick={() => onAction?.('run-script', d)}>
          row run script
        </button>
      ))}
    </div>
  ),
}));

const DEV_1 = '11111111-1111-1111-1111-111111111111';
const DEV_2 = '22222222-2222-2222-2222-222222222222';

const rawDevice = (id: string, hostname: string) => ({
  id,
  hostname,
  osType: 'linux',
  osVersion: '6',
  status: 'online',
  lastSeenAt: new Date().toISOString(),
  orgId: 'org-1',
  siteId: 'site-1',
  agentVersion: '0.131.0',
  tags: [],
});

const SCRIPTS = [
  { id: 'script-user', name: 'Whoami As User', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'user' },
  { id: 'script-system', name: 'Whoami As System', language: 'bash', category: 'General', osTypes: ['linux'], runAs: 'system' },
];

const jsonResponse = (payload: unknown) =>
  ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  vi.mocked(fetchAllDevices).mockResolvedValue({
    data: [rawDevice(DEV_1, 'host-alpha'), rawDevice(DEV_2, 'host-beta')],
  } as never);
  vi.mocked(fetchAllNetworkDevices).mockResolvedValue({ data: [], total: 0, pagesWalked: 1 } as never);
  vi.mocked(fetchAllManualAssets).mockResolvedValue({ data: [], total: 0, pagesWalked: 1 } as never);
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) =>
    String(url).startsWith('/scripts') ? jsonResponse(SCRIPTS) : jsonResponse({ data: [] })
  );
  vi.mocked(executeScript).mockImplementation(async (_scriptId, deviceIds) => ({
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    status: 'queued',
    targets: deviceIds.map((requestedDeviceId, index) => ({
      requestedDeviceId,
      admission: 'admitted' as const,
      executionId: `execution-${index + 1}`,
    })),
  }) as never);
});

async function renderList() {
  render(<DevicesPage />);
  const list = await screen.findByTestId('device-list');
  await waitFor(() => expect(list.getAttribute('data-device-count')).toBe('2'));
}

async function runFromPicker(scriptName: string) {
  fireEvent.click(await screen.findByText(scriptName));
  fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
  await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
  return vi.mocked(executeScript).mock.calls[0];
}

describe('DevicesPage Run Script starts from the saved Run As (#13076)', () => {
  it.each([
    ['Whoami As User', 'user'],
    ['Whoami As System', 'system'],
  ])('row menu: submits %s as %s when Run as is untouched', async (name, expected) => {
    await renderList();
    fireEvent.click(screen.getByTestId(`row-run-script-${DEV_1}`));

    const [, deviceIds, , runAs] = await runFromPicker(name);
    expect(deviceIds).toEqual([DEV_1]);
    expect(runAs).toBe(expected);
  });

  it.each([
    ['Whoami As User', 'user'],
    ['Whoami As System', 'system'],
  ])('bulk bar: submits %s as %s when Run as is untouched', async (name, expected) => {
    await renderList();
    fireEvent.click(screen.getByTestId('bulk-run-script'));

    const [, deviceIds, , runAs] = await runFromPicker(name);
    expect([...deviceIds].sort()).toEqual([DEV_1, DEV_2].sort());
    expect(runAs).toBe(expected);
  });
});
