// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * #13240 W04 Task 21: when the per-person credential is missing, expired or
 * refused, the Assistant says it is reconnecting. Home and This computer use
 * the device credential and keep working. An older agent or server
 * (`not_supported`) keeps today's assistant.
 */

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const handlers = new Map<string, (ev: { payload: unknown }) => void>();
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: (ev: { payload: unknown }) => void) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  }),
}));
vi.mock('../components/shell/ChatView', () => ({ default: () => <div data-testid="chat-view" /> }));

import { invoke } from '@tauri-apps/api/core';

import { AssistantTab } from '../assistant/AssistantTab';
import { ChatDraftContext } from '../assistant/draft';
import { ComputerTab } from '../computer/ComputerTab';
import { HomeTab } from '../home/HomeTab';
import { resetOsAccountForTests } from '../home/osAccount';
import { setUiContext } from '../i18n/uiContext';
import { useChatStore } from '../stores/chatStore';
import { CapabilitiesContext } from './capabilities';
import { ShellIdentityContext, type ShellIdentity } from './identity';
import { ShellNavContext } from './nav';
import { Reconnecting } from './Reconnecting';
import { resetPrincipalForTests } from './usePrincipal';

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: '#1D4ED8', logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};

function wrap(node: ReactNode, identity: ShellIdentity = NORTHWIND) {
  return (
    <CapabilitiesContext.Provider value={{ assistant: 'on', requests: 'off', files: false, computer: true, firstTab: 'home' }}>
      <ShellIdentityContext.Provider value={identity}>
        <ShellNavContext.Provider value={{ tab: 'assistant', go: vi.fn() }}>
          <ChatDraftContext.Provider value={{ draft: '', setDraft: () => {} }}>{node}</ChatDraftContext.Provider>
        </ShellNavContext.Provider>
      </ShellIdentityContext.Provider>
    </CapabilitiesContext.Provider>
  );
}

const PERSONAL = /\/api\/v1\/helper\/(chat|screenshots)/;

/** The Rust side with no per-person credential: personal routes refuse, the rest answer. */
function mockTauri(principal: 'ready' | 'unavailable' | 'not_supported') {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'principal_state') return { status: principal, display_name: null };
    if (cmd === 'get_os_account') return { username: 'dlopez', realName: 'Dana Lopez' };
    if (cmd === 'update_chat_active') return null;
    if (cmd === 'helper_fetch') {
      const url = (args as { request: { url: string } }).request.url;
      if (PERSONAL.test(url) && principal !== 'ready') throw 'principal_unavailable';
      return { status: 200, headers: {}, body: JSON.stringify({ hostname: 'DANA-LT-042', osType: 'Windows', osVersion: '11' }), stream_id: null };
    }
    throw new Error(`unexpected ${cmd}`);
  });
}

beforeEach(() => {
  handlers.clear();
  resetPrincipalForTests();
  resetOsAccountForTests();
  act(() => setUiContext({ locale: 'en' }));
  useChatStore.setState({
    agentConfig: { api_url: 'https://example.test', agent_id: 'a1' },
    connectionState: 'connected',
    sessionId: null,
    messages: [],
    error: null,
    principalStatus: 'not_supported',
    principalBlocked: false,
    pendingRetry: null,
  });
});
afterEach(() => {
  act(() => setUiContext(null));
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.mocked(invoke).mockReset();
});

describe('Reconnecting', () => {
  it('names the partner, and offers the phone line only when a number is known', () => {
    const { rerender } = render(<Reconnecting partnerName="Northwind IT" phone={null} />);
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting to Northwind IT…');
    expect(screen.queryByText(/You can still call/)).toBeNull();

    rerender(<Reconnecting partnerName="Northwind IT" phone="+1 555 0100" />);
    expect(screen.getByText('This will be back in a moment. You can still call +1 555 0100.')).toBeInTheDocument();

    rerender(<Reconnecting partnerName={null} phone={null} />);
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting to your IT team…');
  });
});

describe('personal tabs and the per-person credential', () => {
  it('personal tabs show reconnecting when the credential is missing', async () => {
    mockTauri('unavailable');
    render(wrap(<AssistantTab />));
    expect(await screen.findByText('Reconnecting to Northwind IT…')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a refused credential shows reconnecting too, with no error banner', async () => {
    mockTauri('ready');
    // The server keeps refusing: each retry blocks again.
    const retry: () => Promise<void> = vi.fn(async () => {
      useChatStore.setState({ principalBlocked: true, pendingRetry: retry, error: null });
    });
    useChatStore.setState({ principalBlocked: true, pendingRetry: retry, error: null });
    render(wrap(<AssistantTab />));
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Reconnecting to Northwind IT…')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-view')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Home and This computer render while the credential is missing', async () => {
    mockTauri('unavailable');
    const home = render(wrap(<HomeTab />));
    expect(await screen.findByText('DANA-LT-042')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ask the assistant/ })).toBeInTheDocument();
    expect(screen.queryByText(/Reconnecting/)).toBeNull();
    home.unmount();

    render(wrap(<ComputerTab />));
    expect(await screen.findByText('DANA-LT-042')).toBeInTheDocument();
    expect(screen.queryByText(/Reconnecting/)).toBeNull();
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'principal_state')).toBe(false);
  });

  it('the assistant retries by itself when principal-updated says ready', async () => {
    mockTauri('unavailable');
    const retry = vi.fn(async () => {});
    useChatStore.setState({ principalBlocked: true, pendingRetry: retry });
    render(wrap(<AssistantTab />));
    expect(await screen.findByText('Reconnecting to Northwind IT…')).toBeInTheDocument();
    await waitFor(() => expect(handlers.has('principal-updated')).toBe(true));
    expect(retry).not.toHaveBeenCalled();

    act(() => handlers.get('principal-updated')!({ payload: { status: 'ready', display_name: 'Dana' } }));
    expect(await screen.findByTestId('chat-view')).toBeInTheDocument();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Reconnecting/)).toBeNull();
  });

  it('not_supported keeps today’s assistant behaviour', async () => {
    mockTauri('not_supported');
    render(wrap(<AssistantTab />));
    expect(await screen.findByTestId('chat-view')).toBeInTheDocument();
    await waitFor(() => expect(vi.mocked(invoke)).toHaveBeenCalledWith('principal_state'));
    expect(screen.queryByText(/Reconnecting/)).toBeNull();
    expect(useChatStore.getState().principalStatus).toBe('not_supported');
  });
});
