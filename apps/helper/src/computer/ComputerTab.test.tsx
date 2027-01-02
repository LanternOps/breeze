// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://example.test', agent_id: 'agent-1', helper_version: '0.130.0' } };
  const useChatStore = Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), {
    getState: () => state,
    setState: () => {},
  });
  return { useChatStore };
});

import { invoke } from '@tauri-apps/api/core';

import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { ComputerTab } from './ComputerTab';
import { resetThisComputerForTests, type ThisComputer } from './useThisComputer';

const LOCAL: ThisComputer = {
  name: 'DANA-LT-042',
  account: { username: 'dlopez', realName: 'Dana Lopez' },
  ipAddresses: ['10.0.4.23', '2001:db8::5'],
  osName: 'Windows',
  osVersion: '11 23H2',
  model: 'HP EliteBook 840 G9',
  serial: null,
  lastRestart: new Date(2026, 11, 1, 8, 14).toISOString(),
  storage: [{ mount: 'C:\\', totalBytes: 512 * 1e9, freeBytes: 120 * 1e9 }],
  memoryTotalBytes: 16 * 1024 ** 3,
};

const IDENTITY: ShellIdentity = {
  identity: {
    partnerName: 'Northwind IT',
    primaryColor: null,
    logo: null,
    support: { phone: '+1 555 0100', email: 'help@example.test', hours: null },
  },
  logoUrl: null,
  locale: 'en',
};

const writeText = vi.fn(async (_text: string) => {});

function mockDevice(server: 'online' | 'offline' = 'online') {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === 'get_this_computer') return LOCAL;
    if (cmd === 'helper_fetch') {
      if (server === 'offline') throw new Error('network down');
      return {
        status: 200,
        body: JSON.stringify({ status: 'online', lastSeenAt: new Date(Date.now() - 120_000).toISOString(), serialNumber: '5CG1234XYZ', model: null }),
      };
    }
    throw new Error(`unexpected ${cmd}`);
  });
}

function wrap(node: ReactNode, identity: ShellIdentity = IDENTITY) {
  return <ShellIdentityContext.Provider value={identity}>{node}</ShellIdentityContext.Provider>;
}

beforeEach(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  localStorage.clear();
  resetThisComputerForTests();
  act(() => setUiContext({ locale: 'en' }));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  writeText.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mockDevice();
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.mocked(invoke).mockReset();
  vi.restoreAllMocks();
  act(() => setUiContext(null));
});

describe('This computer', () => {
  it('This computer shows the name large with Copy name and Copy all details', async () => {
    render(wrap(<ComputerTab />));
    const name = await screen.findByRole('heading', { name: 'DANA-LT-042' });
    expect(name).toHaveClass('ws-computer-name-large');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy name' }));
    });
    expect(writeText).toHaveBeenLastCalledWith('DANA-LT-042');

    await screen.findByText('5CG1234XYZ');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all details' }));
    });
    const copied = writeText.mock.calls[writeText.mock.calls.length - 1]![0];
    expect(copied).toBe(
      [
        'Computer: DANA-LT-042',
        'Signed in: Dana Lopez (dlopez)',
        'IP: 10.0.4.23, 2001:db8::5',
        'System: Windows 11 23H2',
        'Model: HP EliteBook 840 G9',
        'Serial: 5CG1234XYZ',
        'Last restart: 2026-12-01 08:14',
        'Assist version: 0.130.0',
      ].join('\n'),
    );
    // Local facts only: nothing about the agent, the server or a credential.
    expect(copied).not.toMatch(/agent-1|example\.test|brz_/);
  });

  it('announces Copied in a polite live region', async () => {
    render(wrap(<ComputerTab />));
    await screen.findByRole('heading', { name: 'DANA-LT-042' });
    const status = screen.getByTestId('computer-copy-status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy name' }));
    });
    expect(status).toHaveTextContent('Copied');
  });

  it('labels the facts section by the name only when the name is known', async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_this_computer') throw new Error('unavailable');
      throw new Error('network down');
    });
    const { container } = render(wrap(<ComputerTab />));
    await screen.findByTestId('computer-facts');
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: 'DANA-LT-042' })).toBeNull();
    for (const el of container.querySelectorAll('[aria-labelledby]')) {
      for (const id of el.getAttribute('aria-labelledby')!.split(/\s+/)) {
        expect(document.getElementById(id), `#${id} referenced by aria-labelledby`).not.toBeNull();
      }
    }
    expect(container.querySelector('section.ws-card')).toHaveAccessibleName('This computer');
  });

  it('This computer lists the account, IP addresses, serial, model, system, last restart, storage and memory, and the footer shows connection state, last check-in and the Assist version', async () => {
    render(wrap(<ComputerTab />));
    const facts = await screen.findByTestId('computer-facts');
    await within(facts).findByText('5CG1234XYZ');
    for (const text of [
      'Dana Lopez (dlopez)',
      '10.0.4.23',
      '2001:db8::5',
      'HP EliteBook 840 G9',
      'Windows 11 23H2',
      '2026-12-01 08:14',
      'C:\\ 120 GB free of 512 GB',
      '16 GB',
    ]) {
      expect(within(facts).getByText(text)).toBeInTheDocument();
    }
    const footer = screen.getByTestId('computer-footer');
    expect(footer).toHaveTextContent('Connected');
    expect(footer).toHaveTextContent('Last check-in');
    expect(footer).toHaveTextContent('2 minutes ago');
    expect(footer).toHaveTextContent('Assist version 0.130.0');
    // The contact card sits beside the facts.
    expect(screen.getByTestId('contact-card')).toHaveTextContent('+1 555 0100');
  });

  it('works with no connection: local facts, and the footer says offline', async () => {
    mockDevice('offline');
    render(wrap(<ComputerTab />, { identity: null, logoUrl: null, locale: null }));
    expect(await screen.findByRole('heading', { name: 'DANA-LT-042' })).toBeInTheDocument();
    expect(screen.getByText('10.0.4.23')).toBeInTheDocument();
    expect(await screen.findByText('Offline')).toBeInTheDocument();
  });

  it('does not say Offline before the server answered', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_this_computer' ? Promise.resolve(LOCAL) : new Promise(() => {}),
    );
    render(wrap(<ComputerTab />));
    await screen.findByRole('heading', { name: 'DANA-LT-042' });
    const footer = screen.getByTestId('computer-footer');
    expect(footer).toHaveTextContent('Connection not known yet');
    expect(footer).not.toHaveTextContent('Offline');
  });

  it('a copy that failed is said, and goes when the next one works', async () => {
    render(wrap(<ComputerTab />));
    const button = await screen.findByRole('button', { name: 'Copy name' });
    writeText.mockRejectedValueOnce(new Error('denied'));
    await act(async () => void fireEvent.click(button));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't copy.");
    expect(screen.queryByText('Copied')).toBeNull();
    await act(async () => void fireEvent.click(button));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('computer-copy-status')).toHaveTextContent('Copied');
  });

  it('a first copy that fails late does not hide that the second one worked', async () => {
    render(wrap(<ComputerTab />));
    const button = await screen.findByRole('button', { name: 'Copy name' });
    let fail!: (e: Error) => void;
    writeText.mockReturnValueOnce(new Promise((_, r) => (fail = r)));
    fireEvent.click(button);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Copy all details' })));
    await act(async () => fail(new Error('denied')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('computer-copy-status')).toHaveTextContent('Copied');
  });
});
