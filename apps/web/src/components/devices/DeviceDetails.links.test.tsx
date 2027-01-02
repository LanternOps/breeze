/**
 * Every form of link to the device page that is built somewhere, and the view it
 * opens. The panels are stubs: which one is mounted is what is tested.
 */
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails from './DeviceDetails';
import type { Device } from './deviceTypes';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response('{}', { status: 404 })),
}));
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: () => [{ key: 'demo:main', extensionName: 'demo', label: 'Demo' }],
  default: ({ descriptorKey }: { descriptorKey: string }) => <div data-testid="view">ext {descriptorKey}</div>,
}));
vi.mock('./DeviceOverviewState', () => ({ default: () => <div data-testid="view">overview</div> }));
vi.mock('./DeviceInfoTab', () => ({ default: () => <div data-testid="view">details</div> }));
vi.mock('./DeviceAssetRecord', () => ({ default: () => null }));
vi.mock('./DevicePatchStatusTab', () => ({ default: () => <div data-testid="view">patches</div> }));
vi.mock('./DeviceFilesystemTab', () => ({ default: () => <div data-testid="view">filesystem</div> }));
vi.mock('./DeviceLinkedProfilesTab', () => ({ default: () => <div data-testid="view">linked-profiles</div> }));
vi.mock('./DeviceAlertHistory', () => ({ default: () => <div data-testid="view">alerts</div> }));
vi.mock('./DeviceEventLogViewer', () => ({ default: () => <div data-testid="view">activities</div> }));
vi.mock('../backup/DeviceBackupTab', () => ({ default: () => <div data-testid="view">backup</div> }));
vi.mock('./DeviceWorkloadsTab', () => ({ default: () => <div data-testid="view">workloads</div> }));
vi.mock('./DeviceRestorePointAttempts', () => ({ default: () => <div data-testid="view">system-restore</div> }));
vi.mock('../tickets/DeviceTicketsTab', () => ({ default: () => <div data-testid="view">tickets {window.location.hash}</div> }));
vi.mock('../topology/TopologyEntry', () => ({ default: () => <div data-testid="view">topology</div> }));
vi.mock('./storage/DeviceStorageCard', () => ({
  default: ({ focused }: { focused?: boolean }) => <div data-testid="view">performance{focused ? ' storage' : ''}</div>,
}));
vi.mock('./DevicePerformanceGraphs', () => ({ default: () => null }));
vi.mock('./DeviceAnomaliesPanel', () => ({
  default: ({ compact, focusedAnomalyId }: { compact?: boolean; focusedAnomalyId?: string }) =>
    compact ? null : <div data-testid="view">anomalies {focusedAnomalyId ?? ''}</div>,
}));
vi.mock('./DeviceScriptHistory', () => ({
  default: ({ highlightExecutionId }: { highlightExecutionId?: string }) => <div data-testid="view">scripts {highlightExecutionId ?? ''}</div>,
}));
vi.mock('./DeviceLogsTab', () => ({
  default: ({ linkedFilter }: { linkedFilter?: { sources?: string[]; from: string } }) => (
    <div data-testid="view">eventlog {linkedFilter ? `${linkedFilter.sources?.join('+') ?? '*'} ${linkedFilter.from}` : ''}</div>
  ),
}));

// No link group, no workloads and not Windows: the tabs those bring are not offered.
const plain = {
  id: 'device-1', hostname: 'edge-01', os: 'linux', osVersion: '24.04', status: 'online', cpuPercent: 1, ramPercent: 1,
  lastSeen: '2026-02-09T10:00:00.000Z', orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'HQ', agentVersion: '1.0.0',
} as Device;

const FROM = '2026-09-24T00:00:00.000Z';
const WINDOW = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent('2026-10-24T00:00:00.000Z')}`;

beforeEach(() => history.replaceState(null, '', '/devices/device-1'));
afterEach(() => history.replaceState(null, '', '/'));

describe('links to the device page', () => {
  it.each<[link: string, view: string, device?: Partial<Device>]>([
    ['', 'overview'],
    ['#overview', 'overview'],
    ['#patches', 'patches'],
    ['#details', 'details'],
    ['#filesystem', 'filesystem'],
    ['#alerts', 'alerts'],
    ['#activities', 'activities'],
    ['#backup', 'backup'],
    ['#anomalies', 'anomalies'],
    ['#anomalies/ep-1', 'anomalies ep-1'],
    ['#scripts', 'scripts'],
    ['#scripts/exec-1', 'scripts exec-1'],
    ['#scripts/view=all', 'scripts'],
    ['#performance', 'performance'],
    ['#performance/storage', 'performance storage'],
    ['#eventlog', 'eventlog'],
    [`#eventlog&${WINDOW}`, `eventlog * ${FROM}`],
    [`#eventlog/disk&${WINDOW}`, `eventlog disk ${FROM}`],
    [`#eventlog&source=a,b&${WINDOW}`, `eventlog a+b ${FROM}`],
    ['#tickets&chat=abc', 'tickets #tickets&chat=abc'],
    ['#chat', 'tickets #tickets'],
    ['#chat/abc', 'tickets #tickets&chat=abc'],
    ['#ext:demo:main', 'ext demo:main'],
    ['#topology', 'topology'],
    ['#topology/view/logical', 'topology'],
    ['#topology', 'topology', { siteId: '' }],
    ['#linked-profiles', 'linked-profiles', { linkGroupId: 'group-1' }],
    ['#linked-profiles', 'overview'],
    // The panel says why there is nothing, on a device that does not offer the tab.
    ['#workloads', 'workloads'],
    ['#workloads/updateAvailable', 'workloads'],
    ['#system-restore', 'system-restore'],
    ['#no-such-tab', 'overview'],
  ])('%s opens %s', async (link, view, extra) => {
    history.replaceState(null, '', `/devices/device-1${link}`);
    render(<DeviceDetails device={{ ...plain, ...extra }} />);
    expect((await screen.findAllByTestId('view')).map((el) => el.textContent?.trim())).toEqual([view]);
  });

  it('opens the same views when the link is followed on the page itself', async () => {
    render(<DeviceDetails device={plain} />);
    for (const [link, view] of [['#scripts/view=all', 'scripts'], ['#chat/abc', 'tickets #tickets&chat=abc'], ['#anomalies/ep-1', 'anomalies ep-1'], ['#workloads', 'workloads'], ['', 'overview']]) {
      act(() => {
        history.replaceState(null, '', `/devices/device-1${link}`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(screen.getByTestId('view').textContent?.trim()).toBe(view);
    }
  });
});
