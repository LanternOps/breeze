import '@/lib/i18n';

import { useMemo, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProxyConnectPopover } from './ProxyConnectPopover';
import { fetchWithAuth } from '../../../stores/auth';
import type { DeviceOption } from './types';

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const LISTED: DeviceOption[] = Array.from({ length: 10 }, (_, i) => ({ id: `dev-${i}`, name: `Agent ${i}`, online: true }));
const FAR: DeviceOption = { id: 'dev-far', name: 'Zulu', online: true };
const search = vi.fn();
const FOUND: DeviceOption[] | null = [FAR];

/** The page's part: a search on the server adds to the list, as useNetworkAsset does. */
function Page({ total = 612, result = FOUND, listed = LISTED, cut = false, suggested = null, answer }: {
  total?: number | null; result?: DeviceOption[] | null; listed?: DeviceOption[]; cut?: boolean; suggested?: string | null; answer?: Promise<void>;
}) {
  const [devices, setDevices] = useState(listed);
  // One object per read of the list, as the hook gives it.
  const moreAgents = useMemo(() => (total === null ? null : {
    listed: listed.length,
    total,
    search: async (text: string) => {
      search(text);
      await answer;
      if (!result) return 'failed' as const;
      setDevices((current) => [...current, ...result.filter((d) => !current.some((c) => c.id === d.id))]);
      return cut ? 'more' as const : 'all' as const;
    },
  }), [total, listed, result, cut, answer]);
  return (
    <ProxyConnectPopover
      variant="header"
      assetId="a1"
      assetIp="10.0.0.5"
      pages={[{ port: 443, scheme: 'https', tls: 'trusted', confirmed: true }]}
      suggestedBridgeDeviceId={suggested}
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
  vi.spyOn(window, 'open').mockReset().mockReturnValue({} as Window);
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
    expect(input).toHaveValue('x');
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

describe('ProxyConnectPopover: the field of the agent', () => {
  const connect = () => screen.getByTestId('proxy-popover-connect');
  const sentAgent = async () => {
    await userEvent.click(connect());
    await waitFor(() => expect(window.open).toHaveBeenCalled());
    return JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body)).deviceId;
  };
  const NO_MATCH = 'No single online agent has this name. Type the full name or the hostname.';

  it('is still on the chosen agent when the panel is opened again after a session', async () => {
    const input = await open(<Page total={null} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'agent 7');
    expect(await sentAgent()).toBe('dev-7');
    await waitFor(() => expect(screen.queryByTestId('proxy-popover-bridge-select')).toBeNull());
    await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
    expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveValue('Agent 7');
    expect(await sentAgent()).toBe('dev-7');
  });

  it('goes back to the last agent when the panel is closed on a text that names none', async () => {
    const input = await open(<Page total={null} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'nobody');
    expect(screen.getByText(NO_MATCH)).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
    expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveValue('Agent 0');
    expect(connect()).toBeEnabled();
  });

  it('takes the plain name of the agent that discovered the asset', async () => {
    const input = await open(<Page total={null} suggested="dev-3" />);
    expect(input).toHaveValue('Agent 3 (discovered this asset)');
    await userEvent.clear(input);
    await userEvent.type(input, 'Agent 3');
    expect(await sentAgent()).toBe('dev-3');
  });

  it('chooses none when a second agent has the name of the one that discovered the asset', async () => {
    const input = await open(<Page total={null} suggested="dev-3" listed={[...LISTED, { id: 'dev-twin', name: 'Agent 3', online: true }]} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'Agent 3');
    expect(connect()).toBeDisabled();
    expect(screen.getByText(NO_MATCH)).toBeInTheDocument();
  });

  it('is replaced by what is typed, right after the panel opened and after a click into it', async () => {
    const input = await open(<Page total={null} />);
    expect(input).toHaveFocus();
    await userEvent.keyboard('Agent 5');
    expect(input).toHaveValue('Agent 5');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByTestId('network-detail-open-web-ui'));
    const again = screen.getByTestId('proxy-popover-bridge-select');
    await userEvent.click(again);
    await userEvent.keyboard('Agent 6');
    expect(again).toHaveValue('Agent 6');
  });

  it('can still be corrected in the middle with a click', async () => {
    const input = await open(<Page total={null} />);
    await userEvent.keyboard('Agnt 5');
    await userEvent.pointer({ target: input, offset: 2, keys: '[MouseLeft]' });
    await userEvent.keyboard('e');
    expect(input).toHaveValue('Agent 5');
  });

  it.each([['a long list', LISTED], ['a short list', LISTED.slice(0, 2)]])('has the name of its label, with %s', async (_what, listed) => {
    const input = await open(<Page total={null} listed={listed} />);
    expect(input).toHaveAccessibleName('Through agent');
  });

  it('says that it is searching while Connect waits for the answer', async () => {
    let done!: () => void;
    const input = await open(<Page answer={new Promise<void>((resolve) => { done = resolve; })} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'Zulu');
    expect(connect()).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Searching the other agents…');
    expect(input).toHaveAttribute('aria-invalid', 'false');
    done();
    await waitFor(() => expect(connect()).toBeEnabled());
    expect(screen.queryByText('Searching the other agents…')).toBeNull();
  });

  it('asks for the hostname when more agents match than the server sent, and takes no name before', async () => {
    const input = await open(<Page cut result={[{ ...FAR, hostname: 'ws-042' }]} />);
    await userEvent.clear(input);
    await userEvent.type(input, 'Zulu');
    expect(await screen.findByText('More agents match than can be listed. Type the full hostname.')).toBeInTheDocument();
    expect(screen.queryByText(NO_MATCH)).toBeNull();
    expect(connect()).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, 'ws-042');
    await waitFor(() => expect(connect()).toBeEnabled());
    expect(await sentAgent()).toBe('dev-far');
  });
});
