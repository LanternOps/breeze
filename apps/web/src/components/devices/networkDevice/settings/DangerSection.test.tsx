// apps/web/src/components/devices/networkDevice/settings/DangerSection.test.tsx
import '@/lib/i18n';

import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DangerSection } from './DangerSection';
import { showToast } from '@/components/shared/Toast';
import { fetchWithAuth } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';
import type { DiscoveredAsset } from '@/components/networkAssets/assetTypes';

const { can } = vi.hoisted(() => ({ can: vi.fn((_resource: string, _action: string) => true) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can }) }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);
const res = (payload: unknown = { success: true }, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const asset: DiscoveredAsset = {
  id: 'asset-1', ip: '10.0.0.2', mac: '—', hostname: 'core-sw-01', label: 'Main Switch',
  type: 'switch', approvalStatus: 'approved', isOnline: true, manufacturer: 'Cisco',
};

const props = { asset, assetId: asset.id, onSaved: vi.fn(), onClose: vi.fn(), onAnnounce: vi.fn() };
const lastCall = () => fetchMock.mock.calls.at(-1)!;
const writes = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method);
type Check = { id: string; name: string; managedByMonitorId: string | null; retiredAt: string | null };
/** `checks`: what the server lists as bound; null when it cannot be read. */
const wire = ({ checks = [], refusal }: { checks?: Check[] | null; refusal?: Response } = {}) =>
  fetchMock.mockImplementation((_url: string, init?: RequestInit) => Promise.resolve(
    init?.method ? refusal ?? res() : checks ? res({ data: checks }) : res({ error: 'down' }, 500)));

beforeEach(() => {
  vi.mocked(showToast).mockClear();
  can.mockReset().mockReturnValue(true);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(res());
  navigateMock.mockReset();
  props.onSaved = vi.fn();
  props.onClose = vi.fn();
  props.onAnnounce = vi.fn();
});

describe('DangerSection — approval', () => {
  it('hides Approve for an already-approved asset and offers Dismiss', () => {
    render(<DangerSection {...props} />);
    expect(screen.queryByTestId('network-settings-approve')).not.toBeInTheDocument();
    expect(screen.getByTestId('network-settings-dismiss')).toBeInTheDocument();
  });

  it('explains the pending state and PATCHes /approve', async () => {
    render(<DangerSection {...props} asset={{ ...asset, approvalStatus: 'pending' }} />);

    expect(screen.getByTestId('network-settings-approval-explainer'))
      .toHaveTextContent('Pending approval: not in Devices & Assets yet.');

    fireEvent.click(screen.getByTestId('network-settings-approve'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastCall()[0]).toBe('/discovery/assets/asset-1/approve');
    expect((lastCall()[1] as RequestInit).method).toBe('PATCH');
    expect(props.onSaved).toHaveBeenCalled();
  });

  it('explains the dismissed state, offers only Approve, and PATCHes /dismiss from approved', async () => {
    const { rerender } = render(<DangerSection {...props} asset={{ ...asset, approvalStatus: 'dismissed' }} />);
    expect(screen.getByTestId('network-settings-approval-explainer'))
      .toHaveTextContent(/hidden from device lists/i);
    expect(screen.queryByTestId('network-settings-dismiss')).not.toBeInTheDocument();

    rerender(<DangerSection {...props} />);
    fireEvent.click(screen.getByTestId('network-settings-dismiss'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastCall()[0]).toBe('/discovery/assets/asset-1/dismiss');
    expect((lastCall()[1] as RequestInit).method).toBe('PATCH');
  });
});

describe('DangerSection — delete', () => {
  const openConfirm = () => fireEvent.click(screen.getByTestId('network-settings-delete'));

  it('enumerates what the delete cascades before asking', async () => {
    render(<DangerSection {...props} />);
    openConfirm();

    const dialog = await screen.findByTestId('network-settings-delete-dialog');
    await screen.findByTestId('network-settings-delete-confirm-input');
    expect(dialog).toHaveTextContent(/SNMP polling configuration/i);
    expect(dialog).toHaveTextContent(/collected metrics/i);
    // The server refuses an asset with checks, so none is ever removed with it.
    expect(dialog).not.toHaveTextContent(/network check/i);
    expect(dialog).toHaveTextContent(/topology/i);
  });

  it('keeps Confirm inert until the display name is typed exactly', async () => {
    render(<DangerSection {...props} />);
    openConfirm();

    const confirm = await screen.findByTestId('network-settings-delete-confirm');
    expect(confirm).toHaveAttribute('aria-disabled', 'true');

    fireEvent.change(await screen.findByTestId('network-settings-delete-confirm-input'), { target: { value: 'Main Swi' } });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(confirm);
    expect(writes()).toEqual([]);
  });

  it('arms on a case-insensitive, trimmed match and then DELETEs, closes and navigates away', async () => {
    render(<DangerSection {...props} />);
    openConfirm();

    fireEvent.change(await screen.findByTestId('network-settings-delete-confirm-input'), {
      target: { value: '  main switch  ' },
    });
    const confirm = screen.getByTestId('network-settings-delete-confirm');
    expect(confirm).not.toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(confirm);

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(lastCall()[0]).toBe('/discovery/assets/asset-1');
    expect((lastCall()[1] as RequestInit).method).toBe('DELETE');
    await waitFor(() => expect(props.onClose).toHaveBeenCalled());
    expect(navigateMock).toHaveBeenCalledWith('/devices#class=network');
  });

  it('stays put when the delete fails — no close, no navigation', async () => {
    wire({ refusal: res({ error: 'Access to this site denied' }, 403) });
    render(<DangerSection {...props} />);
    openConfirm();

    fireEvent.change(await screen.findByTestId('network-settings-delete-confirm-input'), {
      target: { value: 'Main Switch' },
    });
    fireEvent.click(screen.getByTestId('network-settings-delete-confirm'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Access to this site denied' })));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('falls back to hostname, then IP, for the phrase when there is no display name', async () => {
    render(<DangerSection {...props} asset={{ ...asset, label: null }} />);
    openConfirm();

    fireEvent.change(await screen.findByTestId('network-settings-delete-confirm-input'), {
      target: { value: 'core-sw-01' },
    });
    expect(screen.getByTestId('network-settings-delete-confirm')).not.toHaveAttribute('aria-disabled', 'true');
  });
});

describe('DangerSection — an asset with network checks', () => {
  const PING: Check = { id: 'c1', name: 'Ping core switch', managedByMonitorId: 'mon-1', retiredAt: null };
  const OLD: Check = { id: 'c2', name: 'Old web check', managedByMonitorId: 'mon-2', retiredAt: '2026-11-01T00:00:00.000Z' };
  const LOOSE: Check = { id: 'c3', name: 'Loose check', managedByMonitorId: null, retiredAt: null };
  const refused = () => res({ error: 'asset_has_retained_network_checks', monitorIds: ['mon-1'], checkIds: ['c1', 'c3'] }, 409);
  const openConfirm = () => fireEvent.click(screen.getByTestId('network-settings-delete'));
  const typeAndConfirm = async () => {
    fireEvent.change(await screen.findByTestId('network-settings-delete-confirm-input'), { target: { value: 'Main Switch' } });
    fireEvent.click(screen.getByTestId('network-settings-delete-confirm'));
  };

  it('says so before a name is typed, names the checks, retired ones too, and links their monitors', async () => {
    wire({ checks: [PING, OLD, LOOSE] });
    render(<DangerSection {...props} />);
    openConfirm();

    const list = await screen.findByTestId('network-settings-delete-checks');
    expect(fetchMock).toHaveBeenCalledWith('/monitors?assetId=asset-1&includeRetired=true');
    expect(screen.getByTestId('network-settings-delete-dialog')).toHaveTextContent('"Main Switch" can\'t be deleted while network checks are bound to it.');
    expect(screen.getByRole('link', { name: 'Ping core switch' })).toHaveAttribute('href', '/alerts/monitors/mon-1');
    // The monitor of a retired check is gone; a check without one has nothing to open.
    expect(list).toHaveTextContent('Old web check (retired)');
    expect(list).toHaveTextContent('Loose check');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.queryByTestId('network-settings-delete-confirm-input')).toBeNull();
    fireEvent.click(screen.getByTestId('network-settings-delete-confirm'));
    expect(writes()).toEqual([]);
  });

  it.each([['approved', true], ['pending', false], ['dismissed', false]] as const)('of a %s asset: advises to dismiss it instead: %s', async (approvalStatus, advised) => {
    wire({ checks: [PING] });
    render(<DangerSection {...props} asset={{ ...asset, approvalStatus }} />);
    openConfirm();
    await screen.findByTestId('network-settings-delete-checks');
    // The answer is read out: it stands where "Loading" stood.
    expect(screen.getByRole('status')).toHaveTextContent(/can't be deleted/);
    expect(screen.queryByText('To take it off the device lists, dismiss it instead.') !== null).toBe(advised);
  });

  it('names the checks without a link to a person who may not open monitors', async () => {
    can.mockImplementation((resource) => resource !== 'alerts');
    wire({ checks: [PING] });
    render(<DangerSection {...props} />);
    openConfirm();
    expect(await screen.findByTestId('network-settings-delete-checks')).toHaveTextContent('Ping core switch');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('a refusal says why in words and opens the question again with the checks', async () => {
    wire({ refusal: refused() });
    render(<DangerSection {...props} />);
    openConfirm();
    await screen.findByTestId('network-settings-delete-confirm-input');
    // Bound by somebody else after the question was opened.
    wire({ checks: [PING], refusal: refused() });
    await typeAndConfirm();

    expect(await screen.findByRole('link', { name: 'Ping core switch' })).toBeInTheDocument();
    expect(showToast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'error', message: 'Not deleted: network checks are bound to this asset.',
    }));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('links the monitors of the refusal when the checks cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    wire({ checks: null, refusal: refused() });
    render(<DangerSection {...props} />);
    openConfirm();
    await typeAndConfirm();
    expect(await screen.findByRole('link', { name: 'Open monitor' })).toHaveAttribute('href', '/alerts/monitors/mon-1');
    expect(screen.queryByTestId('network-settings-delete-confirm-input')).toBeNull();
  });

  it('a refusal without names offers no monitor to a person who may not open one', async () => {
    can.mockImplementation((resource) => resource !== 'alerts');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    wire({ checks: null, refusal: refused() });
    render(<DangerSection {...props} />);
    openConfirm();
    await typeAndConfirm();
    expect(await screen.findByText(/can't be deleted while network checks are bound/)).toBeInTheDocument();
    expect(screen.queryByText('Open monitor')).toBeNull();
  });

  it('a late answer does not open a question that was closed', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    render(<DangerSection {...props} />);
    openConfirm();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await act(async () => answer(res({ data: [PING] })));
    expect(screen.queryByTestId('network-settings-delete-dialog')).toBeNull();
  });
});

describe('DangerSection — a person who may not change devices', () => {
  it.each(['pending', 'approved', 'dismissed'] as const)('reads that the asset is %s and is offered no change', (approvalStatus) => {
    can.mockImplementation((resource, action) => !(resource === 'devices' && action === 'write'));
    render(<DangerSection {...props} asset={{ ...asset, approvalStatus }} />);
    expect(screen.getByTestId('network-settings-approval-explainer')).not.toBeEmptyDOMElement();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('Delete asset')).toBeNull();
  });
});

it('shows a refresh error after a successful mutation when onSaved returns false', async () => {
  render(<DangerSection {...props} onSaved={vi.fn().mockResolvedValue(false)} />);
  fireEvent.click(screen.getByTestId('network-settings-dismiss'));
  await waitFor(() => expect(showToast).toHaveBeenCalledWith({
    type: 'error', message: 'Saved, but the page could not refresh. Reload to see the change.',
  }));
});
