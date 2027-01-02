/** What the device record asks of the shared record layout. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails from './DeviceDetails';
import type { Device } from './deviceTypes';

const extensions = vi.hoisted(() => ({ tabs: [] as Array<{ key: string; extensionName: string; label: string }> }));

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response('{}', { status: 404 })),
}));
vi.mock('../../lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: 'scripts', action: 'read' }], can: () => false }),
}));
vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: () => extensions.tabs,
  default: ({ descriptorKey }: { descriptorKey: string }) => <div data-testid="view">ext {descriptorKey}</div>,
}));
vi.mock('./DeviceOverviewState', () => ({ default: () => <div data-testid="view">overview</div> }));
vi.mock('./DeviceInfoTab', () => ({ default: () => <div data-testid="view">details</div> }));
vi.mock('./DeviceAssetRecord', () => ({ default: () => null }));
vi.mock('./DeviceLogsTab', () => ({ default: () => <div data-testid="view">eventlog</div> }));
vi.mock('./DeviceScriptHistory', () => ({ default: () => <div data-testid="view">scripts</div> }));
vi.mock('./networkIsolation/IsolationBadge', () => ({ DeviceIsolationBadge: () => <span data-testid="isolation">Isolated</span> }));

const device = {
  id: 'device-1', hostname: 'edge-01', displayName: 'Edge', os: 'linux', osVersion: '24.04', status: 'online', cpuPercent: 1,
  ramPercent: 1, lastSeen: '2026-02-09T10:00:00.000Z', orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'HQ',
  agentVersion: '1.0.0', pendingReboot: true,
} as Device;

const open = (hash: string) => history.replaceState(null, '', `/devices/device-1${hash}`);
const view = () => screen.getByTestId('view').textContent;

// jsdom measures nothing, so the other tabs are under More.
const choose = (tab: string) => {
  fireEvent.click(screen.getByTestId('device-tab-more'));
  fireEvent.click(screen.getByTestId(`device-tab-${tab}`));
};

beforeEach(() => {
  extensions.tabs = [];
  open('');
});
afterEach(() => history.replaceState(null, '', '/'));

describe('the device in the shared record layout', () => {
  it('drops the keys of the event log and its source on leaving it, and keeps a key that is not its own', () => {
    open('#eventlog/disk&from=a&to=b&source=c&other=1');
    render(<DeviceDetails device={device} />);
    choose('details');
    expect(window.location.hash).toBe('#details&other=1');
    expect(view()).toBe('details');
  });

  it('leaves the "all runs" view of the Scripts tab without a trace of it in the hash', () => {
    open('#scripts/view=all');
    render(<DeviceDetails device={device} />);
    expect(view()).toBe('scripts');
    choose('details');
    expect(window.location.hash).toBe('#details');
    expect(view()).toBe('details');
  });

  it('rewrites a link to a tab that does not exist in place', async () => {
    open('#no-such-tab');
    const entries = history.length;
    render(<DeviceDetails device={device} />);
    await waitFor(() => expect(window.location.hash).toBe('#overview'));
    expect(history.length).toBe(entries);
  });

  it('waits with a link to an extension tab until that tab arrives', () => {
    open('#ext:demo:main');
    const { rerender } = render(<DeviceDetails device={device} />);
    expect(view()).toBe('overview');
    expect(window.location.hash).toBe('#ext:demo:main');
    extensions.tabs = [{ key: 'demo:main', extensionName: 'demo', label: 'Demo' }];
    act(() => rerender(<DeviceDetails device={{ ...device }} />));
    expect(view()).toBe('ext demo:main');
  });

  it('adds one history entry per tab, and keeps Back between them away from the router', () => {
    // The shipped script every layout loads ahead of the router.
    // eslint-disable-next-line no-new-func -- our own committed file
    new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
    const router = vi.fn();
    window.addEventListener('popstate', router);
    const { unmount } = render(<DeviceDetails device={device} />);
    const entries = history.length;
    choose('details');
    expect(history.length).toBe(entries + 1);
    const back = () => window.dispatchEvent(new PopStateEvent('popstate', { state: { index: 0 } }));
    router.mockClear();
    back();
    expect(router).not.toHaveBeenCalled();
    open('?view=other');
    back();
    expect(router).toHaveBeenCalledTimes(1);
    open('');
    unmount();
    back();
    expect(router).toHaveBeenCalledTimes(2);
    window.removeEventListener('popstate', router);
  });

  it('names the panel by its tab', () => {
    render(<DeviceDetails device={device} />);
    expect(screen.getByRole('tabpanel', { name: 'Overview' })).toContainElement(screen.getByTestId('view'));
  });

  it('shows one status, and isolation and a pending reboot among the facts', () => {
    render(<DeviceDetails device={device} />);
    const facts = screen.getByTestId('device-facts');
    expect(within(facts).getByTestId('isolation')).toBeInTheDocument();
    expect(within(facts).getByTestId('device-pending-reboot-badge')).toBeInTheDocument();
    expect(within(facts).queryByTestId('device-status-pill')).toBeNull();
    expect(screen.getByTestId('device-status-pill')).toHaveTextContent(/^Online$/);
  });

  it('gives the page the whole description, and draws nothing beside it', () => {
    const renderRecord = vi.fn(() => <p>drawn by the page</p>);
    const { container } = render(<DeviceDetails device={device} renderRecord={renderRecord} />);
    expect(container).toHaveTextContent(/^drawn by the page$/);
    expect(renderRecord).toHaveBeenCalledWith(expect.objectContaining({ kind: 'device', id: 'device-1', activeTab: 'overview' }));
  });
});
