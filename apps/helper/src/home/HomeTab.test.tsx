// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://example.test', helper_version: '0.131.0' } };
  const useChatStore = Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), {
    getState: () => state,
    setState: () => {},
  });
  return { useChatStore };
});

import { invoke } from '@tauri-apps/api/core';

import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { ShellNavContext } from '../shell/nav';
import { CapabilitiesContext } from '../shell/capabilities';
import type { AssistCapabilities } from '../shell/tabs';
import { resetOsAccountForTests } from './osAccount';
import { resetThisComputerForTests } from '../computer/useThisComputer';
import { HomeBand } from './BrandBand';
import { HomeTab } from './HomeTab';
import { resetRequestsForTests, useRequestsStore } from '../requests/requestsStore';
import { summary } from '../requests/testFixtures';

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: '#1D4ED8', logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const CAPS: AssistCapabilities = { assistant: 'on', requests: 'off', files: false, computer: true, firstTab: 'home' };

const go = vi.fn();
function wrap(node: ReactNode, identity: ShellIdentity = NORTHWIND, caps: AssistCapabilities = CAPS) {
  return (
    <CapabilitiesContext.Provider value={caps}>
      <ShellIdentityContext.Provider value={identity}>
        <ShellNavContext.Provider value={{ tab: 'home', go }}>{node}</ShellNavContext.Provider>
      </ShellIdentityContext.Provider>
    </CapabilitiesContext.Provider>
  );
}

function mockTauri(account: { username: string; realName: string | null } = { username: 'dlopez', realName: 'Dana Lopez' }) {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === 'get_os_account') return account;
    if (cmd === 'helper_fetch') {
      return { status: 200, body: JSON.stringify({ hostname: 'DANA-LT-042', osType: 'Windows', osVersion: '11 23H2' }) };
    }
    throw new Error(`unexpected ${cmd}`);
  });
}

const writeText = vi.fn(async () => {});

beforeEach(() => {
  resetOsAccountForTests();
  resetThisComputerForTests();
  go.mockReset();
  act(() => setUiContext({ locale: 'en' }));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  writeText.mockClear();
  mockTauri();
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.mocked(invoke).mockReset();
});

describe('Home', () => {
  it('Home shows the band with the app name, greeting and partner line', async () => {
    render(wrap(<HomeBand />));
    expect(await screen.findByText('Hi Dana. How can we help?')).toBeInTheDocument();
    expect(
      screen.getByText('This is how you reach Northwind IT, the team that looks after this computer.'),
    ).toBeInTheDocument();
  });

  it('greets by the username when the account has no real name', async () => {
    mockTauri({ username: 'dlopez', realName: null });
    render(wrap(<HomeBand />));
    expect(await screen.findByText('Hi dlopez. How can we help?')).toBeInTheDocument();
  });

  it('greets without a name when the account is unknown', async () => {
    mockTauri({ username: '', realName: null });
    render(wrap(<HomeBand />));
    expect(await screen.findByText('How can we help?')).toBeInTheDocument();
  });

  it('a "Last, First" real name greets by the first name', async () => {
    mockTauri({ username: 'dlopez', realName: 'Lopez, Dana' });
    render(wrap(<HomeBand />));
    expect(await screen.findByText('Hi Dana. How can we help?')).toBeInTheDocument();
  });

  it('the computer card says so when the details cannot be loaded', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_os_account') return { username: 'dlopez', realName: null };
      if (cmd === 'helper_fetch') return { status: 500, body: '' };
      throw new Error(`unexpected ${cmd}`);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(wrap(<HomeTab />));
    const card = await screen.findByTestId('home-computer');
    expect(await within(card).findByText('Failed to load device info')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Copy the computer name' })).toBeNull();
  });

  it('Home shows a tile only for an available capability', async () => {
    const { unmount } = render(wrap(<HomeTab />));
    await screen.findByText('DANA-LT-042');
    expect(screen.getByRole('button', { name: /Ask the assistant/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Send a request/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /My requests/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Ask the assistant/ }));
    expect(go).toHaveBeenCalledWith('assistant');
    unmount();

    render(wrap(<HomeTab />, NORTHWIND, { ...CAPS, assistant: 'off', requests: 'on' }));
    await screen.findByText('DANA-LT-042');
    expect(screen.queryByRole('button', { name: /Ask the assistant/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Send a request to Northwind IT/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /My requests/ })).toBeInTheDocument();
  });

  it('a failed copy is said on the computer card until a copy works', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(wrap(<HomeTab />));
    const card = await screen.findByTestId('home-computer');
    const copy = await within(card).findByRole('button', { name: 'Copy the computer name' });
    writeText.mockRejectedValueOnce(new Error('denied'));
    await act(async () => void fireEvent.click(copy));
    expect(within(card).getByRole('alert')).toHaveTextContent("Couldn't copy.");
    await act(async () => void fireEvent.click(copy));
    expect(within(card).queryByRole('alert')).toBeNull();
  });

  it('Home shows the computer name with a Copy button that copies it', async () => {
    render(wrap(<HomeTab />));
    const card = await screen.findByTestId('home-computer');
    expect(await within(card).findByText('DANA-LT-042')).toBeInTheDocument();
    expect(within(card).getByText('Dana Lopez')).toBeInTheDocument();
    expect(within(card).getByText('Windows 11 23H2')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(card).getByRole('button', { name: 'Copy the computer name' }));
    });
    expect(writeText).toHaveBeenCalledWith('DANA-LT-042');
    expect(within(card).getByText('Copied')).toBeInTheDocument();
  });

  it('Home fits 360x520 with a 60-character name and no logo', async () => {
    const long = 'N'.repeat(60);
    act(() => setUiContext({ locale: 'en', branding: { displayName: long } }));
    const { container } = render(
      wrap(
        <>
          <HomeBand />
          <HomeTab />
        </>,
      ),
    );
    await screen.findByText('DANA-LT-042');
    for (const el of Array.from(container.querySelectorAll<HTMLElement>('*'))) {
      for (const prop of ['width', 'minWidth'] as const) {
        const px = parseFloat(el.style[prop]);
        if (!Number.isNaN(px)) expect(px, `${el.className} ${prop}`).toBeLessThanOrEqual(360);
      }
    }
  });

  it('Home renders without a prompt identity', async () => {
    render(
      wrap(
        <>
          <HomeBand />
          <HomeTab />
        </>,
        { identity: null, logoUrl: null, locale: null },
        { ...CAPS, requests: 'on' },
      ),
    );
    expect(await screen.findByText('This is how you reach your IT team, the people who look after this computer.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Send a request to your IT team/ })).toBeInTheDocument();
    expect(screen.getByText('Provided by your IT team')).toBeInTheDocument();
  });

  it('names the partner in the footer', async () => {
    render(wrap(<HomeTab />));
    expect(await screen.findByText('Provided by Northwind IT')).toBeInTheDocument();
  });
});

// #13240 W02 (Task 12): local facts, the contact card, and Home with no connection.
describe('Home with This computer and the contact card', () => {
  const SUPPORT = { phone: '+1 555 0100', email: 'help@example.test', hours: null };
  const WITH_SUPPORT: ShellIdentity = {
    ...NORTHWIND,
    identity: { ...NORTHWIND.identity!, support: SUPPORT },
  };
  const LOCAL = {
    name: 'DANA-LT-042',
    account: { username: 'dlopez', realName: 'Dana Lopez' },
    ipAddresses: ['10.0.4.23'],
    osName: 'Windows',
    osVersion: '11 23H2',
    model: null,
    serial: null,
    lastRestart: null,
    storage: [],
    memoryTotalBytes: 0,
  };

  beforeEach(() => {
    localStorage.clear();
    resetThisComputerForTests();
  });

  it('Home shows the computer card and the phone number with no connection', async () => {
    // Earlier, with a connection: the identity carried the contact, and the server the serial.
    localStorage.setItem(
      'breeze-assist-contact',
      JSON.stringify({ partnerName: 'Northwind IT', support: SUPPORT }),
    );
    localStorage.setItem(
      'breeze-assist-this-computer',
      JSON.stringify({ serial: '5CG1234XYZ', model: null, lastCheckIn: null }),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_os_account') return { username: 'dlopez', realName: 'Dana Lopez' };
      if (cmd === 'get_this_computer') return LOCAL;
      if (cmd === 'helper_fetch') throw new Error('network down');
      throw new Error(`unexpected ${cmd}`);
    });
    // Now: no identity (the agent connection is gone).
    render(wrap(<HomeTab />, { identity: null, logoUrl: null, locale: null }));
    const card = await screen.findByTestId('home-computer');
    expect(await within(card).findByText('DANA-LT-042')).toBeInTheDocument();
    expect(within(card).getByText('10.0.4.23')).toBeInTheDocument();
    expect(within(card).getByText('5CG1234XYZ')).toBeInTheDocument();
    expect(within(card).queryByText('Failed to load device info')).toBeNull();
    expect(screen.getByTestId('contact-card')).toHaveTextContent('+1 555 0100');
  });

  it('Home shows the contact card in place of the request tiles when requests are off', async () => {
    const { unmount } = render(wrap(<HomeTab />, WITH_SUPPORT));
    await screen.findByText('DANA-LT-042');
    expect(screen.getByTestId('contact-card')).toHaveTextContent('help@example.test');
    expect(screen.queryByRole('button', { name: /Send a request/ })).toBeNull();
    unmount();

    render(wrap(<HomeTab />, WITH_SUPPORT, { ...CAPS, requests: 'on' }));
    await screen.findByText('DANA-LT-042');
    expect(screen.queryByTestId('contact-card')).toBeNull();
    expect(screen.getByRole('button', { name: /Send a request to Northwind IT/ })).toBeInTheDocument();
  });

  it('Home keeps working when the assistant is off', async () => {
    render(wrap(<HomeTab />, WITH_SUPPORT, { ...CAPS, assistant: 'off' }));
    expect(await screen.findByText('DANA-LT-042')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Ask the assistant/ })).toBeNull();
    expect(screen.getByTestId('contact-card')).toBeInTheDocument();
  });
});

describe('Home with requests on', () => {
  const ON: AssistCapabilities = { ...CAPS, requests: 'on' };
  afterEach(() => resetRequestsForTests());

  it('Home shows the request tiles and My requests with the latest line when requests are on', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000 - 60_000).toISOString();
    resetRequestsForTests();
    useRequestsStore.setState({
      requests: [
        summary({ id: 'a', subject: 'Printer offline', unread: true, lastReplyBy: 'Sam Rivera', lastActivityAt: twoHoursAgo }),
        summary({ id: 'b', subject: 'Old one', state: 'done' }),
      ],
    });
    render(wrap(<HomeTab />, NORTHWIND, ON));
    await act(async () => {});
    const send = screen.getByRole('button', { name: /Send a request to Northwind IT/ });
    const mine = screen.getByRole('button', { name: /My requests \(1\)/ });
    expect(mine).toHaveTextContent('Printer offline · Sam Rivera replied 2 hours ago');
    // The MSP's contact card gives way to the request tiles (§5.6).
    expect(screen.queryByTestId('contact-card')).toBeNull();

    fireEvent.click(send);
    expect(go).toHaveBeenLastCalledWith('requests');
    expect(useRequestsStore.getState().view).toEqual({ kind: 'form' });
    fireEvent.click(mine);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
  });

  it('a request with no new reply shows its state on the My requests line', async () => {
    resetRequestsForTests();
    useRequestsStore.setState({ requests: [summary({ subject: 'New monitor', state: 'waiting' })] });
    render(wrap(<HomeTab />, NORTHWIND, ON));
    await act(async () => {});
    expect(screen.getByRole('button', { name: /My requests/ })).toHaveTextContent('New monitor · Waiting on you');
  });

  it('a new reply with no staff name shows the state and the unread mark, never a name', async () => {
    resetRequestsForTests();
    useRequestsStore.setState({ requests: [summary({ subject: 'Printer offline', state: 'waiting', unread: true, lastReplyBy: null })] });
    render(wrap(<HomeTab />, NORTHWIND, ON));
    await act(async () => {});
    const mine = screen.getByRole('button', { name: /My requests/ });
    expect(mine).toHaveTextContent('Printer offline · Waiting on you · New reply');
    expect(mine).not.toHaveTextContent('replied');
  });

  it('the replied time comes from lastReplyAt when the API sends it', async () => {
    resetRequestsForTests();
    const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000 - 60_000).toISOString();
    useRequestsStore.setState({
      requests: [summary({ subject: 'Printer offline', unread: true, lastReplyBy: 'Sam Rivera', lastReplyAt: fiveHoursAgo, lastActivityAt: new Date().toISOString() })],
    });
    render(wrap(<HomeTab />, NORTHWIND, ON));
    await act(async () => {});
    expect(screen.getByRole('button', { name: /My requests/ })).toHaveTextContent('Sam Rivera replied 5 hours ago');
  });

  it('with no requests yet, My requests has no count and no latest line', async () => {
    resetRequestsForTests();
    useRequestsStore.setState({ requests: [] });
    render(wrap(<HomeTab />, NORTHWIND, ON));
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'My requests' })).toBeInTheDocument();
  });
});
