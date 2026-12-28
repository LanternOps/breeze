import '@/lib/i18n';

import { useMemo, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProxyConnectPopover } from './ProxyConnectPopover';
import { fetchWithAuth } from '../../../stores/auth';
import type { DeviceOption } from './types';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const LISTED: DeviceOption[] = Array.from({ length: 10 }, (_, i) => ({ id: `dev-${i}`, name: `Agent ${i}`, online: true }));
const FAR: DeviceOption = { id: 'dev-far', name: 'Zulu', online: true };
const search = vi.fn();
const FOUND: DeviceOption[] | null = [FAR];

/** The page's part: a search on the server adds to the list, as useNetworkAsset does. */
function Page({ total = 612, result = FOUND, listed = LISTED }: { total?: number | null; result?: DeviceOption[] | null; listed?: DeviceOption[] }) {
  const [devices, setDevices] = useState(listed);
  // One object per read of the list, as the hook gives it.
  const moreAgents = useMemo(() => (total === null ? null : {
    listed: listed.length,
    total,
    search: async (text: string) => {
      search(text);
      if (!result) return false;
      setDevices((current) => [...current, ...result.filter((d) => !current.some((c) => c.id === d.id))]);
      return true;
    },
  }), [total, listed, result]);
  return (
    <ProxyConnectPopover
      variant="header"
      assetId="a1"
      assetIp="10.0.0.5"
      pages={[{ port: 443, scheme: 'https', tls: 'trusted', confirmed: true }]}
      suggestedBridgeDeviceId={null}
      devices={devices}
      devicesError={false}
      onRetryDevices={() => {}}
      onAnnounce={() => {}}
      moreAgents={moreAgents}
    />
  );
}
const open = async (page = <Page />) => {
  render(page);
  await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
  return screen.getByTestId<HTMLInputElement>('proxy-popover-bridge-select');
};

beforeEach(() => {
  search.mockReset();
  vi.spyOn(window, 'open').mockReset().mockReturnValue(null);
  fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ tunnel: { id: 'tun-1' } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
});

describe('ProxyConnectPopover: a site with more agents than the list holds', () => {
  it('says how many of the online agents are listed, and nothing when all of them are', async () => {
    await open();
    expect(screen.getByTestId('proxy-popover-more-agents')).toHaveTextContent('10 of 612 online agents are listed. Type a name to find another.');
  });

  it('says nothing when every agent is listed', async () => {
    await open(<Page total={null} />);
    expect(screen.queryByTestId('proxy-popover-more-agents')).toBeNull();
  });

  it('keeps the first letter that is typed over the chosen agent', async () => {
    const input = await open(<Page total={null} />);
    expect(input).toHaveValue('Agent 0');
    await userEvent.type(input, 'x');
    expect(input).toHaveValue('Agent 0x');
  });

  it('finds an agent that is not listed by its name, and connects through it', async () => {
    const input = await open();
    await userEvent.clear(input);
    await userEvent.type(input, 'Zulu');
    await waitFor(() => expect(screen.getByTestId('proxy-popover-connect')).toBeEnabled());
    expect(input).toHaveValue('Zulu');
    expect(search).toHaveBeenLastCalledWith('Zulu');
    await userEvent.click(screen.getByTestId('proxy-popover-connect'));
    await waitFor(() => expect(window.open).toHaveBeenCalled());
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)).deviceId).toBe('dev-far');
  });

  it('says that the search failed, and keeps the typed name', async () => {
    const input = await open(<Page result={null} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'Zulu');
    expect(await screen.findByText("Couldn't search the other agents. Type again to retry.")).toBeInTheDocument();
    expect(input).toHaveValue('Zulu');
  });

  it('offers the search also when only a few agents are listed', async () => {
    const input = await open(<Page listed={LISTED.slice(0, 2)} />);
    expect(input.tagName).toBe('INPUT');
  });

  it('finds an agent by its hostname when it goes by another name', async () => {
    const input = await open(<Page result={[{ ...FAR, name: 'Front Desk', hostname: 'ws-042' }]} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'ws-042');
    await waitFor(() => expect(screen.getByTestId('proxy-popover-connect')).toBeEnabled());
    expect(input).toHaveValue('ws-042');
    await userEvent.click(screen.getByTestId('proxy-popover-connect'));
    await waitFor(() => expect(window.open).toHaveBeenCalled());
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)).deviceId).toBe('dev-far');
  });

  it('leaves the typed text alone when an answer arrives in the middle of a name', async () => {
    const input = await open(<Page result={[{ ...FAR, name: 'Web' }, { id: 'dev-ws', name: 'Web Server', online: true }]} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'Web ');
    await waitFor(() => expect(screen.getByTestId('proxy-popover-connect')).toBeEnabled());
    expect(input).toHaveValue('Web ');
    await userEvent.type(input, 'Server');
    expect(input).toHaveValue('Web Server');
  });

  it('says that nothing matches, or that a name is not one agent alone, and does not connect', async () => {
    const input = await open(<Page result={[{ id: 'dev-twin', name: 'Agent 3', online: true }]} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'Agent 3');
    // The list already holds one of that name; the server knows of another.
    expect(screen.getByTestId('proxy-popover-connect')).toBeDisabled();
    const note = 'No single online agent has this name. Type the full name or the hostname.';
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(screen.getByTestId('proxy-popover-connect')).toBeDisabled();
    await userEvent.type(input, ' nobody');
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('Agent 3 nobody'));
    expect(await screen.findByText(note)).toBeInTheDocument();
  });
});
