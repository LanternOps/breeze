import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectAgainDialog } from './ConnectAgainDialog';
import QuickSupportPage from './QuickSupportPage';
import RemoteToolsPage from './RemoteToolsPage';
import DeviceActions from '../devices/DeviceActions';
import type { RemoteSession } from './SessionHistory';
import type { Device } from '../devices/deviceTypes';
import TicketEndpointLine from '../tickets/TicketEndpointLine';
import TicketEndpointPanel from '../tickets/TicketEndpointPanel';
import { useTicketEndpoint } from '../tickets/useTicketEndpoint';
import { fetchWithAuth } from '@/stores/auth';

/**
 * On Linux the main click opens the browser only when the screen is sure that
 * no default tool is set up. A screen that says so too early would pass over
 * the tool, one that drops the field would never open the browser (#12361).
 */
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { tokens: null; user: undefined }) => unknown) => select({ tokens: null, user: undefined }),
}));
vi.mock('@/hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/stores/orgStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/orgStore')>()),
  useOrgStore: () => ({ organizations: [] }),
}));
vi.mock('./ConnectDesktopButton', () => ({
  default: ({ remoteAccessDefaultProviderId: id, noDefaultTool, compact, standalone }: { remoteAccessDefaultProviderId?: string | null; noDefaultTool?: boolean; compact?: boolean; standalone?: boolean }) => (
    <div data-testid="default-tool" data-place={compact ? (standalone ? 'alone' : 'in a menu') : undefined}>{`${id ?? 'null'} ${noDefaultTool ? 'none set up' : 'not sure'}`}</div>
  ),
}));

const NONE = { remoteAccessDefaultProviderId: null, hasRemoteAccessLauncher: false, remoteAccessLaunchSkipReason: 'no_provider_configured' };
const CANNOT_LAUNCH = { ...NONE, remoteAccessLaunchSkipReason: 'missing_device_identifier' };
const RUSTDESK = { remoteAccessDefaultProviderId: 'rustdesk', hasRemoteAccessLauncher: true, remoteAccessLaunchSkipReason: null };
const ANSWERS = [[NONE, 'null none set up'], [CANNOT_LAUNCH, 'null not sure'], [RUSTDESK, 'rustdesk not sure'], [{}, 'null not sure']] as const;

let device: Promise<object>;
const answer = (body: object) => ({ id: 'dev-1', hostname: 'ws-01', osType: 'windows', status: 'online', remoteAccessProviders: [], ...body });

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockImplementation(async (path) => {
    if (path !== '/devices/dev-1') return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    const body = await device;
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

function Line() {
  const endpoint = useTicketEndpoint('dev-1', true);
  return <TicketEndpointLine deviceId="dev-1" deviceHostname={null} endpoint={endpoint} canRemote onOpenDetails={() => {}} />;
}
const panel = (
  <TicketEndpointPanel deviceId="dev-1" deviceHostname={null} orgId="org-1" hasAssignee={false} readOnly onLinkDevice={() => {}} onUnlinkDevice={() => {}} />
);
const tools = <RemoteToolsPage deviceId="dev-1" deviceName="ws-01" deviceOs="windows" />;

const again = <ConnectAgainDialog session={{ id: 's-1', deviceId: 'dev-1', deviceHostname: 'ws-01', type: 'desktop' } as RemoteSession} onClose={() => {}} />;

describe('what a screen tells Connect Desktop about the default tool', () => {
  it('Remote Tools is not sure before the device is read', async () => {
    let read!: (body: object) => void;
    device = new Promise((resolve) => { read = resolve; });
    render(tools);
    expect(await screen.findByTestId('default-tool')).toHaveTextContent('null not sure');
    read(answer(NONE));
    await waitFor(() => expect(screen.getByTestId('default-tool')).toHaveTextContent('null none set up'));
  });

  it.each([['Remote Tools', tools], ['the ticket panel', panel], ['the ticket line', <Line key="line" />], ['Connect again', again]])('%s passes on what the server says', async (_, host) => {
    for (const [body, text] of ANSWERS) {
      device = Promise.resolve(answer(body));
      const { unmount } = render(host);
      await waitFor(() => expect(screen.getByTestId('default-tool')).toHaveTextContent(text));
      unmount();
    }
  });

  const record = {
    id: 'dev-1', hostname: 'ws-01', os: 'windows', osVersion: '11', status: 'online', cpuPercent: 1, ramPercent: 1, lastSeen: '', orgId: 'org-1',
    orgName: 'Org', siteId: 'site-1', siteName: 'HQ', agentVersion: '1.0.0', tags: [], remoteAccessDefaultProviderId: 'rustdesk', noDefaultRemoteTool: true,
  } as Device;

  it.each([['the device page', false, false], ['its compact menu', true, false], ['its phone sheet', false, true]])('%s passes both on', (_, compact, phone) => {
    vi.stubGlobal('matchMedia', (media: string) => ({ matches: phone && media.includes('max-width'), media, addEventListener() {}, removeEventListener() {} }));
    render(<DeviceActions device={record} compact={compact} />);
    if (compact) fireEvent.click(screen.getByTestId('device-actions-menu'));
    if (phone) fireEvent.click(screen.getByTestId('device-actions-sheet-trigger'));
    expect(screen.getByTestId('default-tool')).toHaveTextContent('rustdesk none set up');
  });
});

describe('where the compact button stands, which decides whether Tab reaches it', () => {
  const place = async () => (await screen.findByTestId('default-tool')).dataset.place;

  it('alone in the ticket panel', async () => {
    device = Promise.resolve(answer(NONE));
    render(panel);
    expect(await place()).toBe('alone');
  });

  it('alone on Quick Support', async () => {
    const session = { id: 'ss-1', status: 'ready', createdAt: '2026-08-04T12:00:00.000Z', codeExpiresAt: '2099-01-01T00:00:00.000Z', hardExpiresAt: '2099-01-01T00:00:00.000Z', deviceId: 'dev-1', deviceOnline: true, attributedOrgId: null, attributionLabel: null, endedAt: null, endedReason: null, createdByUserId: 'user-1' };
    vi.mocked(fetchWithAuth).mockImplementation(async (path) => ({
      ok: true, status: 200, json: async () => (String(path).includes('?') ? { sessions: [session] } : session),
    }) as unknown as Response);
    render(<QuickSupportPage />);
    fireEvent.click(await screen.findByTestId('quick-support-row'));
    expect(await place()).toBe('alone');
  });
});
