import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RemoteToolsPage from './RemoteToolsPage';
import TicketEndpointLine from '../tickets/TicketEndpointLine';
import TicketEndpointPanel from '../tickets/TicketEndpointPanel';
import { useTicketEndpoint } from '../tickets/useTicketEndpoint';
import { fetchWithAuth } from '@/stores/auth';

/**
 * On Linux the main click opens the browser only when the screen says there is
 * no default tool (null). A screen that says so before it knows, or that drops
 * the field, would pass over the tool or never open the browser (#12361).
 */
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('./ConnectDesktopButton', () => ({
  default: ({ remoteAccessDefaultProviderId: id }: { remoteAccessDefaultProviderId?: string | null }) => (
    <div data-testid="default-tool">{id === undefined ? 'unknown' : id === null ? 'none' : id}</div>
  ),
}));

const DEVICE = { id: 'dev-1', hostname: 'ws-01', osType: 'windows', status: 'online', remoteAccessProviders: [] };
let answerDevice: (body: object) => void;

beforeEach(() => {
  const device = new Promise<object>((resolve) => { answerDevice = resolve; });
  vi.mocked(fetchWithAuth).mockImplementation(async (path) => {
    if (path !== '/devices/dev-1') return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    const body = await device;
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
});
afterEach(() => vi.clearAllMocks());

function Line() {
  const endpoint = useTicketEndpoint('dev-1', true);
  return <TicketEndpointLine deviceId="dev-1" deviceHostname={null} endpoint={endpoint} canRemote onOpenDetails={() => {}} />;
}
const panel = (
  <TicketEndpointPanel deviceId="dev-1" deviceHostname={null} orgId="org-1" hasAssignee={false} readOnly onLinkDevice={() => {}} onUnlinkDevice={() => {}} />
);

describe('what a screen tells Connect Desktop about the default tool', () => {
  it('Remote Tools does not know it before the device is read', async () => {
    render(<RemoteToolsPage deviceId="dev-1" deviceName="ws-01" deviceOs="windows" />);
    expect(await screen.findByTestId('default-tool')).toHaveTextContent('unknown');
    answerDevice({ ...DEVICE, remoteAccessDefaultProviderId: null });
    await waitFor(() => expect(screen.getByTestId('default-tool')).toHaveTextContent('none'));
  });

  it.each([['the ticket panel', panel], ['the ticket line', <Line key="line" />]])('%s passes it on', async (_, host) => {
    for (const [value, text] of [[null, 'none'], ['rustdesk', 'rustdesk'], [undefined, 'unknown']] as const) {
      const device = { ...DEVICE, remoteAccessDefaultProviderId: value };
      vi.mocked(fetchWithAuth).mockImplementation(async (path) => (
        { ok: path === '/devices/dev-1', status: path === '/devices/dev-1' ? 200 : 404, json: async () => device } as unknown as Response));
      const { unmount } = render(host);
      expect(await screen.findByTestId('default-tool')).toHaveTextContent(text);
      unmount();
    }
  });
});
