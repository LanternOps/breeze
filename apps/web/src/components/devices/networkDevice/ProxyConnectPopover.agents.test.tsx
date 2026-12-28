import '@/lib/i18n';

import { useState } from 'react';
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

/** The page's part: a search on the server adds to the list, as useNetworkAsset does. */
function Page({ total = 612 as number | null, result = [FAR] as DeviceOption[] | null }) {
  const [devices, setDevices] = useState(LISTED);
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
      moreAgents={total === null ? null : {
        listed: LISTED.length,
        total,
        search: async (text) => {
          search(text);
          if (!result) return false;
          setDevices((current) => [...current, ...result.filter((d) => !current.some((c) => c.id === d.id))]);
          return true;
        },
      }}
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
});
