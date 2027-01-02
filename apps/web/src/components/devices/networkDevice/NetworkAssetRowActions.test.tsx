import '@/lib/i18n';

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NetworkAssetRowActions, assetNameWithAddress } from './NetworkAssetRowActions';
import { fetchWithAuth } from '@/stores/auth';
import { showToast } from '@/components/shared/Toast';
import { navigateTo } from '@/lib/navigation';

type Grant = { resource: string; action: string };
const account = vi.hoisted(() => ({ user: undefined as { permissions?: { resource: string; action: string }[] } | undefined }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(account),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const READ: Grant = { resource: 'devices', action: 'read' };
const WRITE: Grant = { resource: 'devices', action: 'write' };
const EXECUTE: Grant = { resource: 'devices', action: 'execute' };
const REMOTE: Grant = { resource: 'remote', action: 'access' };
const ALL = [READ, WRITE, EXECUTE, REMOTE];
const ASSET = { id: 'a1', name: 'core-sw-01', ipAddress: '10.0.0.2' };
const RECORD = { id: 'a1', orgId: 'org-1', siteId: 'site-1', assetType: 'switch', ipAddress: '10.0.0.2', openPorts: [{ port: 80, service: 'http' }] };
const writes = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method)
  .map(([url, init]) => [(init as RequestInit).method, url, (init as RequestInit).body]);
const openMenu = () => userEvent.click(screen.getByTestId('network-row-menu-a1'));
const itemIds = () => screen.getAllByRole('menuitem').map((i) => i.getAttribute('data-testid'));

beforeEach(() => {
  account.user = { permissions: ALL };
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method) return Promise.resolve(res({ success: true }));
    if (url === '/discovery/assets/a1') return Promise.resolve(res({ data: RECORD }));
    return Promise.resolve(res({ data: [{ id: 'dev-1', hostname: 'pc-1', status: 'online' }] }));
  });
});

describe('assetNameWithAddress', () => {
  it('puts the address after the name, once', () => {
    expect(assetNameWithAddress(ASSET)).toBe('core-sw-01 (10.0.0.2)');
    expect(assetNameWithAddress({ name: '10.0.0.2', ipAddress: '10.0.0.2' })).toBe('10.0.0.2');
    expect(assetNameWithAddress({ name: 'Status page', ipAddress: null })).toBe('Status page');
  });
});

describe('NetworkAssetRowActions', () => {
  it('offers the record, its web page and its monitoring settings, and asks the server for nothing before a press', async () => {
    render(<NetworkAssetRowActions asset={ASSET} />);
    expect(screen.getByTestId('network-row-menu-a1')).toHaveAccessibleName('Actions for core-sw-01');
    await openMenu();
    expect(itemIds()).toEqual(['network-row-open-a1', 'network-row-web-ui-a1', 'network-row-settings-a1']);
    expect(screen.getByTestId('network-row-open-a1')).toHaveAttribute('href', '/devices/network/a1');
    expect(screen.getByTestId('network-row-settings-a1')).toHaveAttribute('href', '/devices/network/a1#overview/settings/monitoring');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the label of the web page button on one line, before and while its panel is open', async () => {
    render(<NetworkAssetRowActions asset={ASSET} />);
    const oneLine = () => {
      const button = screen.getByTestId('network-row-open-web-ui-a1');
      // The panel's own button takes the place of this one, so the rule stands on what holds both.
      expect(button.closest('[class*="whitespace-nowrap"]')).toHaveClass('shrink-0', '[&_button[aria-expanded]]:whitespace-nowrap');
      expect(button).toHaveAttribute('aria-expanded');
    };
    oneLine();
    await userEvent.click(screen.getByTestId('network-row-open-web-ui-a1'));
    await screen.findByRole('dialog');
    oneLine();
  });

  it('offers no web page for an asset without an address', async () => {
    render(<NetworkAssetRowActions asset={{ ...ASSET, ipAddress: null }} />);
    expect(screen.queryByTestId('network-row-open-web-ui-a1')).toBeNull();
    await openMenu();
    expect(itemIds()).toEqual(['network-row-open-a1', 'network-row-settings-a1']);
  });

  it('opens the web page panel from the menu too, and reads the asset again after it was closed', async () => {
    render(<NetworkAssetRowActions asset={ASSET} />);
    await openMenu();
    await userEvent.click(screen.getByTestId('network-row-web-ui-a1'));
    expect(await screen.findByTestId('proxy-popover-page')).toHaveTextContent('80 · HTTP');
    expect(screen.queryByTestId('proxy-popover-port')).toBeNull();
    expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    const reads = fetchMock.mock.calls.length;
    await openMenu();
    await userEvent.click(screen.getByTestId('network-row-web-ui-a1'));
    expect(await screen.findByTestId('network-detail-proxy-popover')).toBeInTheDocument();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(reads);
  });

  it('says in the panel of the row that the site has more agents', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(res(url === '/discovery/assets/a1'
      ? { data: RECORD }
      : { data: [{ id: 'dev-1', hostname: 'pc-1', status: 'online' }], pagination: { nextCursor: 'c', limit: 1, total: 612 } })));
    render(<NetworkAssetRowActions asset={ASSET} />);
    await userEvent.click(screen.getByTestId('network-row-open-web-ui-a1'));
    expect(await screen.findByText('1 of 612 online agents are listed. Type a name to find another.')).toBeInTheDocument();
  });

  it('offers the web page only when the list knows of one', async () => {
    const { rerender } = render(<NetworkAssetRowActions asset={ASSET} webPages={[{ port: 80, scheme: 'http', confirmed: false }]} />);
    expect(screen.getByTestId('network-row-open-web-ui-a1')).toBeInTheDocument();
    rerender(<NetworkAssetRowActions asset={ASSET} webPages={[]} />);
    expect(screen.queryByTestId('network-row-open-web-ui-a1')).toBeNull();
    await openMenu();
    expect(itemIds()).toEqual(['network-row-open-a1', 'network-row-settings-a1']);
  });

  it.each([
    ['none was found', [{ port: 443, service: 'https', web: null }], 'No web page was found on this asset'],
    ['none was looked for', null, 'This asset was not checked for web pages yet'],
  ])('says after the press that %s, with a way to the device page, and opens no panel', async (_what, openPorts, message) => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(res({ data: url === '/discovery/assets/a1' ? { ...RECORD, openPorts } : [] })));
    render(<NetworkAssetRowActions asset={ASSET} />);
    await userEvent.click(screen.getByTestId('network-row-open-web-ui-a1'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    const toast = vi.mocked(showToast).mock.calls[0]![0];
    expect(toast).toMatchObject({ type: 'info', message, action: { label: 'Open network asset' } });
    toast.action!.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/devices/network/a1');
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    expect(screen.getByTestId('network-row-open-web-ui-a1')).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByTestId('network-row-open-web-ui-a1')).toHaveFocus();
  });

  const answerPorts = (openPorts: unknown) => fetchMock.mockImplementation((url: string) => Promise.resolve(
    res({ data: url === '/discovery/assets/a1' ? { ...RECORD, openPorts } : [{ id: 'dev-1', hostname: 'pc-1', status: 'online' }] })));
  const pressButton = () => userEvent.click(screen.getByTestId('network-row-open-web-ui-a1'));
  const PAGE_80 = { port: 80, scheme: 'http', confirmed: false } as const;

  it('offers on each press what the scan found by then', async () => {
    render(<NetworkAssetRowActions asset={ASSET} />);
    await pressButton();
    expect(await screen.findByTestId('proxy-popover-page')).toHaveTextContent('80 · HTTP');
    await userEvent.keyboard('{Escape}');
    expect(screen.getByTestId('network-row-open-web-ui-a1')).toHaveFocus();
    answerPorts([{ port: 80, service: 'http', web: null }, { port: 8443, service: 'https', web: { scheme: 'https', checkedAt: 'x' } }]);
    await pressButton();
    expect(await screen.findByTestId('proxy-popover-page')).toHaveTextContent('8443 · HTTPS');
  });

  it('says on a later press that no page is left, and opens no panel', async () => {
    render(<NetworkAssetRowActions asset={ASSET} />);
    await pressButton();
    await screen.findByTestId('network-detail-proxy-popover');
    await userEvent.keyboard('{Escape}');
    answerPorts([{ port: 80, service: 'http', web: null }]);
    await pressButton();
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(vi.mocked(showToast).mock.calls[0]![0]).toMatchObject({ type: 'info', message: 'No web page was found on this asset' });
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
  });

  it('says that a later read failed, not that there is no page', async () => {
    render(<NetworkAssetRowActions asset={ASSET} />);
    await pressButton();
    await screen.findByTestId('network-detail-proxy-popover');
    await userEvent.keyboard('{Escape}');
    fetchMock.mockImplementation(() => Promise.resolve(res({}, 500)));
    await pressButton();
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    const toast = vi.mocked(showToast).mock.calls[0]![0];
    expect(toast.type).toBe('error');
    expect(toast.message).not.toMatch(/web page/i);
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    expect(screen.getByTestId('network-row-open-web-ui-a1')).toHaveAttribute('aria-disabled', 'false');
  });

  it('starts the read over when the pages of the row change before it has an answer', async () => {
    let first!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => { first = resolve; }));
    const { rerender } = render(<NetworkAssetRowActions asset={ASSET} webPages={[PAGE_80]} />);
    await pressButton();
    const old = first;
    answerPorts([{ port: 80, service: 'http', web: null }, { port: 8080, service: 'http', web: { scheme: 'http', checkedAt: 'x' } }]);
    rerender(<NetworkAssetRowActions asset={ASSET} webPages={[{ port: 8080, scheme: 'http', confirmed: true }]} />);
    await act(async () => old(res({ data: RECORD })));
    expect(await screen.findByTestId('proxy-popover-page')).toHaveTextContent('8080 · HTTP');
  });

  it('does not read again for a list that only drew the same pages again', async () => {
    const { rerender } = render(<NetworkAssetRowActions asset={ASSET} webPages={[PAGE_80]} />);
    await pressButton();
    rerender(<NetworkAssetRowActions asset={ASSET} webPages={[{ ...PAGE_80 }]} />);
    await screen.findByTestId('network-detail-proxy-popover');
    expect(fetchMock.mock.calls.filter(([url]) => url === '/discovery/assets/a1')).toHaveLength(1);
  });

  it('keeps an open panel when the list finds no page any more, then goes and gives the focus to the row menu', async () => {
    const { rerender } = render(<NetworkAssetRowActions asset={ASSET} webPages={[PAGE_80]} />);
    await pressButton();
    await screen.findByTestId('network-detail-proxy-popover');
    rerender(<NetworkAssetRowActions asset={ASSET} webPages={[]} />);
    expect(screen.getByTestId('proxy-popover-page')).toHaveTextContent('80 · HTTP');
    expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
    expect(screen.queryByTestId('network-row-open-web-ui-a1')).toBeNull();
    expect(screen.getByTestId('network-row-menu-a1')).toHaveFocus();
  });

  it('leaves the focus where the person put it when they leave the panel', async () => {
    render(<><NetworkAssetRowActions asset={ASSET} /><input aria-label="after" /></>);
    await pressButton();
    await screen.findByTestId('network-detail-proxy-popover');
    act(() => screen.getByLabelText('after').focus());
    await waitFor(() => expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull());
    await waitFor(() => expect(screen.getByLabelText('after')).toHaveFocus());
  });

  it('tells a screen reader that the page opened, although the panel is gone by then', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    render(<NetworkAssetRowActions asset={ASSET} />);
    await pressButton();
    await screen.findByTestId('network-detail-proxy-popover');
    fetchMock.mockResolvedValue(res({ tunnel: { id: 'tun-1' } }));
    await userEvent.click(screen.getByTestId('proxy-popover-connect'));
    await waitFor(() => expect(screen.getByRole('status')).not.toBeEmptyDOMElement());
    expect(screen.queryByTestId('network-detail-proxy-popover')).toBeNull();
  });

  it('pauses and resumes at once, with the requests of the record', async () => {
    const onChanged = vi.fn();
    const { rerender } = render(<NetworkAssetRowActions asset={ASSET} snmp={{ configured: true, isActive: true }} onChanged={onChanged} />);
    await openMenu();
    await userEvent.click(screen.getByTestId('network-row-pause-a1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    rerender(<NetworkAssetRowActions asset={ASSET} snmp={{ configured: true, isActive: false }} onChanged={onChanged} />);
    await openMenu();
    expect(screen.queryByTestId('network-row-disable-a1')).toBeNull();
    await userEvent.click(screen.getByTestId('network-row-resume-a1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
    expect(writes()).toEqual([
      ['PATCH', '/monitoring/assets/a1/snmp', JSON.stringify({ isActive: false })],
      ['PATCH', '/monitoring/assets/a1/snmp', JSON.stringify({ isActive: true })],
    ]);
  });

  it('asks before it disables SNMP monitoring, and the question names the asset with its address', async () => {
    const onChanged = vi.fn();
    render(<NetworkAssetRowActions asset={ASSET} snmp={{ configured: true, isActive: true }} onChanged={onChanged} />);
    await openMenu();
    await userEvent.click(screen.getByTestId('network-row-disable-a1'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('core-sw-01 (10.0.0.2)');
    expect(writes()).toEqual([]);
    await userEvent.click(screen.getByTestId('network-row-disable-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(writes()).toEqual([['PATCH', '/monitoring/assets/a1/snmp', JSON.stringify({ isActive: false })]]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['pending', ['approve', 'dismiss']],
    ['approved', ['dismiss']],
    ['dismissed', ['approve']],
  ] as const)('offers for a %s asset what its record offers', async (approvalStatus, expected) => {
    render(<NetworkAssetRowActions asset={ASSET} approvalStatus={approvalStatus} />);
    await openMenu();
    expect(itemIds().filter((id) => /approve|dismiss/.test(id!))).toEqual(expected.map((a) => `network-row-${a}-a1`));
  });

  const CHANGES = ['pause', 'disable', 'approve', 'dismiss'];
  it.each([
    ['may only read', [READ], [], false],
    ['has permissions that are not loaded yet', undefined, [], false],
    ['may change devices', [READ, WRITE], CHANGES, false],
    ['may run commands but has no remote access', [READ, EXECUTE], [], false],
    ['has remote access but may not run commands', [READ, REMOTE], [], false],
    ['may connect to a web page', [READ, EXECUTE, REMOTE], [], true],
    ['may do everything', [{ resource: '*', action: '*' }], CHANGES, true],
  ] as const)('offers a person who %s only what the server accepts', async (_who, permissions, changes, webUi) => {
    account.user = { permissions: permissions as Grant[] | undefined };
    render(<NetworkAssetRowActions asset={ASSET} snmp={{ configured: true, isActive: true }} approvalStatus="pending" onViewDetails={vi.fn()} />);
    expect(screen.queryByTestId('network-row-open-web-ui-a1') !== null).toBe(webUi);
    await openMenu();
    expect(itemIds()).toEqual(['open', ...(webUi ? ['web-ui'] : []), 'details', 'settings', ...changes].map((id) => `network-row-${id}-a1`));
  });

  it('offers Resume only to a person who may change devices', async () => {
    account.user = { permissions: [READ] };
    render(<NetworkAssetRowActions asset={ASSET} snmp={{ configured: true, isActive: false }} />);
    await openMenu();
    expect(screen.queryByTestId('network-row-resume-a1')).toBeNull();
  });

  it('takes no second change while the first has no answer', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    render(<NetworkAssetRowActions asset={ASSET} approvalStatus="pending" />);
    await openMenu();
    await userEvent.click(screen.getByTestId('network-row-approve-a1'));
    await openMenu();
    expect(screen.getByTestId('network-row-dismiss-a1')).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByTestId('network-row-dismiss-a1'));
    expect(writes()).toHaveLength(1);
    await act(async () => answer(res({ success: true })));
    await waitFor(() => expect(screen.getByTestId('network-row-dismiss-a1')).not.toHaveAttribute('aria-disabled'));
  });

  it('a refused change is told once and does not read the list again', async () => {
    fetchMock.mockResolvedValue(res({ error: 'No access' }, 403));
    const onChanged = vi.fn();
    render(<NetworkAssetRowActions asset={ASSET} approvalStatus="pending" onChanged={onChanged} />);
    await openMenu();
    await userEvent.click(screen.getByTestId('network-row-approve-a1'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(vi.mocked(showToast).mock.calls[0]![0]).toMatchObject({ type: 'error' });
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a press in the menu is not a press on the row', async () => {
    const onRow = vi.fn();
    const onDetails = vi.fn();
    render(<div onClick={onRow}><NetworkAssetRowActions asset={ASSET} onViewDetails={onDetails} /></div>);
    await openMenu();
    await userEvent.click(screen.getByTestId('network-row-details-a1'));
    expect(onDetails).toHaveBeenCalledTimes(1);
    expect(onRow).not.toHaveBeenCalled();
  });
});
