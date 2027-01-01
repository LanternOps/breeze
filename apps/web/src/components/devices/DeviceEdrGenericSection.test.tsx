import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HttpError } from '@/lib/httpError';

const fetchEdrEndpoints = vi.fn();
const fetchEdrActions = vi.fn().mockResolvedValue([]);
const requestEdrEndpointAction = vi.fn();
vi.mock('@/lib/edrProviders', () => ({
  fetchEdrEndpoints: (...a: unknown[]) => fetchEdrEndpoints(...a),
  fetchEdrActions: (...a: unknown[]) => fetchEdrActions(...a),
  requestEdrEndpointAction: (...a: unknown[]) => requestEdrEndpointAction(...a),
  edrProviderLabel: (k: string) => (k === 'bitdefender' ? 'Bitdefender GravityZone' : null),
}));

import DeviceEdrGenericSection from './DeviceEdrGenericSection';

function endpoint(id: string, over: Record<string, unknown> = {}) {
  return {
    id, orgId: 'org-1', connectionId: 'conn-1', tenantId: 't1', tenantName: 'Acme Co',
    provider: 'bitdefender', vendorEndpointId: `v-${id}`, hostname: 'h', fqdn: null,
    osPlatform: 'windows', osName: 'Windows 11', agentVersion: '7.9.1', health: 'healthy',
    online: true, isolationState: 'not_isolated', lastSeenAt: '2026-10-01T10:00:00Z',
    breezeDeviceId: 'dev-1', deviceMatchSource: 'auto_hostname', ...over,
  };
}

beforeEach(() => {
  fetchEdrEndpoints.mockReset();
  fetchEdrActions.mockClear();
});

describe('DeviceEdrGenericSection', () => {
  it('renders nothing when there are no linked endpoints', async () => {
    fetchEdrEndpoints.mockResolvedValue([]);
    const { container } = render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    await waitFor(() => expect(fetchEdrEndpoints).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
    expect(fetchEdrEndpoints).toHaveBeenCalledWith({ deviceId: 'dev-1', orgId: 'org-1', state: 'linked' });
  });

  it('renders one card per linked endpoint', async () => {
    fetchEdrEndpoints.mockResolvedValue([endpoint('e1'), endpoint('e2', { provider: 'other', connectionId: 'c2' })]);
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('device-edr-endpoint-e1')).toBeInTheDocument();
    expect(screen.getByTestId('device-edr-endpoint-e2')).toBeInTheDocument();
    expect(screen.getAllByText('Bitdefender GravityZone').length).toBeGreaterThan(0);
    expect(screen.queryByTestId(/device-edr-duplicate-/)).toBeNull();
  });

  it('shows a missing last-seen time as unknown (#12821)', async () => {
    fetchEdrEndpoints.mockResolvedValue([endpoint('e1', { lastSeenAt: null })]);
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('device-edr-last-seen-e1')).toHaveTextContent(/^Unknown$/);
  });

  // #12825: for a provider whose list does not refresh health / online, they are as of the last
  // details read. Past the freshness bound they are shown as not verified, never as healthy.
  it('#12825: health and status past the freshness bound show as not verified, with the time they were read', async () => {
    fetchEdrEndpoints.mockResolvedValue([
      endpoint('stale', { stateStale: true, vendorDetailSyncedAt: '2026-09-20T10:00:00Z' }),
      endpoint('fresh', { stateStale: false, vendorDetailSyncedAt: '2026-10-01T09:00:00Z' }),
    ]);
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" timezone="UTC" />);
    const staleHealth = await screen.findByTestId('device-edr-health-stale');
    expect(staleHealth).toHaveTextContent('Not recently verified');
    expect(staleHealth).not.toHaveTextContent('Healthy');
    expect(screen.getByTestId('device-edr-status-stale')).toHaveTextContent(/^Unknown$/);
    expect(screen.getByTestId('device-edr-state-as-of-stale')).toHaveTextContent(/^as of .*2026/);
    expect(screen.getByTestId('device-edr-health-fresh')).toHaveTextContent('Healthy');
    expect(screen.getByTestId('device-edr-status-fresh')).toHaveTextContent(/^Online$/);
    expect(screen.getByTestId('device-edr-state-as-of-fresh')).toHaveTextContent(/^as of .*2026/);
  });

  it('#12825: a row from an API without the freshness fields shows health as before, with no time', async () => {
    fetchEdrEndpoints.mockResolvedValue([endpoint('e1')]);
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('device-edr-health-e1')).toHaveTextContent(/^Healthy$/);
    expect(screen.queryByTestId('device-edr-state-as-of-e1')).toBeNull();
  });

  it('warns when the same provider is linked through two connections', async () => {
    fetchEdrEndpoints.mockResolvedValue([endpoint('e1'), endpoint('e2', { connectionId: 'conn-2' })]);
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('device-edr-duplicate-bitdefender')).toBeInTheDocument();
  });

  it('renders no buttons', async () => {
    fetchEdrEndpoints.mockResolvedValue([endpoint('e1')]);
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    await screen.findByTestId('device-edr-endpoint-e1');
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('renders nothing when the request is denied (403)', async () => {
    fetchEdrEndpoints.mockRejectedValue(new HttpError(403, 'Forbidden'));
    const { container } = render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    await waitFor(() => expect(fetchEdrEndpoints).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it('#12789: after an action is requested the endpoint list is re-read, so the button reflects the in-flight row', async () => {
    const reason = 'This action is already in progress for this target';
    fetchEdrEndpoints
      .mockResolvedValueOnce([endpoint('e1', { actions: [{ action: 'scan', available: true, reason: null }] })])
      .mockResolvedValueOnce([endpoint('e1', { actions: [{ action: 'scan', available: false, reason }] })]);
    requestEdrEndpointAction.mockResolvedValue({ data: [{ endpointId: 'e1', actionId: 'a1', status: 'queued' }] });
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('edr-action-scan'));
    await waitFor(() => expect(fetchEdrEndpoints).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('edr-action-scan')).toBeDisabled());
    expect(screen.getByTestId('edr-action-scan')).toHaveAttribute('title', reason);
    // The card stays mounted while it refreshes (no loading flash).
    expect(screen.getByTestId('device-edr-endpoint-e1')).toBeInTheDocument();
  });

  describe('after a move to another organization', () => {
    const deferred = () => {
      let resolve = (_: unknown) => {};
      let reject = (_: unknown) => {};
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      return { promise, resolve: (v: unknown) => act(async () => resolve(v)), reject: (v: unknown) => act(async () => reject(v)) };
    };
    const card = (id: string) => endpoint(id, { actions: [{ action: 'scan', available: true, reason: null }] });
    const act1 = async () => {
      requestEdrEndpointAction.mockResolvedValue({ data: [{ endpointId: 'e1', actionId: 'a1', status: 'queued' }] });
      fireEvent.click(await screen.findByTestId('edr-action-scan'));
      await waitFor(() => expect(fetchEdrEndpoints).toHaveBeenCalledTimes(2));
    };

    it.each(['before', 'after'])('the read after an action, answered %s the new cards, never shows the old ones', async (when) => {
      const [old, fresh] = [deferred(), deferred()];
      fetchEdrEndpoints.mockResolvedValueOnce([card('e1')]).mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
      const { rerender } = render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
      await act1();
      rerender(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-2" />);
      await waitFor(() => expect(fetchEdrEndpoints).toHaveBeenLastCalledWith({ deviceId: 'dev-1', orgId: 'org-2', state: 'linked' }));
      if (when === 'before') await old.resolve([card('e1')]);
      await fresh.resolve([card('e2')]);
      if (when === 'after') await old.resolve([card('e1')]);
      expect(screen.getByTestId('device-edr-endpoint-e2')).toBeInTheDocument();
      expect(screen.queryByTestId('device-edr-endpoint-e1')).toBeNull();
      expect(fetchEdrEndpoints).toHaveBeenCalledTimes(3);
    });

    it('an action that is answered only then: the newest read shows the new cards, or says that it failed', async () => {
      const [sent, first, second] = [deferred(), deferred(), deferred()];
      fetchEdrEndpoints.mockResolvedValueOnce([card('e1')]).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      requestEdrEndpointAction.mockReturnValue(sent.promise);
      const { rerender } = render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
      fireEvent.click(await screen.findByTestId('edr-action-scan'));
      rerender(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-2" />);
      await sent.resolve({ data: [{ endpointId: 'e1', actionId: 'a1', status: 'queued' }] });
      await waitFor(() => expect(fetchEdrEndpoints).toHaveBeenCalledTimes(3));
      await first.resolve([card('e2')]);
      await second.reject(new HttpError(500, 'Server Error'));
      expect(screen.getByTestId('device-edr-generic-error')).toBeInTheDocument();
    });
  });

  it('keeps the cards when the read after an action fails', async () => {
    fetchEdrEndpoints
      .mockResolvedValueOnce([endpoint('e1', { actions: [{ action: 'scan', available: true, reason: null }] })])
      .mockRejectedValueOnce(new HttpError(500, 'Server Error'));
    requestEdrEndpointAction.mockResolvedValue({ data: [{ endpointId: 'e1', actionId: 'a1', status: 'queued' }] });
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('edr-action-scan'));
    await waitFor(() => expect(fetchEdrEndpoints).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('device-edr-endpoint-e1')).toBeInTheDocument();
    expect(screen.queryByTestId('device-edr-generic-error')).toBeNull();
  });

  it('shows a non-alarming error line on a non-403 failure', async () => {
    fetchEdrEndpoints.mockRejectedValue(new HttpError(500, 'Server Error'));
    render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('device-edr-generic-error')).toBeInTheDocument();
  });

  it('reads the action history again after an action of the threat list, and not the endpoints', async () => {
    fetchEdrEndpoints.mockResolvedValue([endpoint('e1')]);
    const { rerender } = render(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" threatActionsSent={0} />);
    await waitFor(() => expect(fetchEdrActions).toHaveBeenCalledTimes(1));
    rerender(<DeviceEdrGenericSection deviceId="dev-1" orgId="org-1" threatActionsSent={1} />);
    await waitFor(() => expect(fetchEdrActions).toHaveBeenCalledTimes(2));
    expect(fetchEdrEndpoints).toHaveBeenCalledTimes(1);
  });
});
