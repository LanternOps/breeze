import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '../../lib/i18n';

const server = vi.hoisted(() => ({ features: {} as Record<string, unknown> | 'unreadable' }));
const viewer = vi.hoisted(() => ({ user: null as { isPlatformAdmin?: boolean } | null }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(async () => {
    if (server.features === 'unreadable') throw new TypeError('Failed to fetch');
    return Response.json({ features: server.features });
  }),
  useAuthStore: (select: (state: typeof viewer) => unknown) => select(viewer),
}));

import { useFeaturesStore } from '../../stores/featuresStore';
import McpUrlCard from './McpUrlCard';

function renderCard() {
  return render(
    <I18nextProvider i18n={i18n}>
      <McpUrlCard />
    </I18nextProvider>,
  );
}

describe('McpUrlCard', () => {
  beforeEach(() => {
    server.features = {};
    useFeaturesStore.setState(useFeaturesStore.getInitialState(), true);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('the OAuth card heading carries no Beta badge: the page heading owns it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    render(
      <I18nextProvider i18n={i18n}>
        <McpUrlCard requireOAuth />
      </I18nextProvider>,
    );
    const heading = await screen.findByRole('heading', { level: 2 });
    expect(heading).toBeTruthy();
    expect(screen.queryByTestId('maturity-badge-mcp_oauth')).toBeNull();
  });

  it('shows no Beta badge when OAuth is not required', async () => {
    renderCard();
    await screen.findByRole('heading', { level: 2 });
    expect(screen.queryByTestId('maturity-badge-mcp_oauth')).toBeNull();
  });

  // G4-6: the card only described the OAuth flow, but the API also accepts an
  // `X-API-Key` header (with ai:read/ai:write scope) — mcpServer.ts:241-269.
  // That path was undocumented on the page.
  it('mentions the X-API-Key header as an alternative to OAuth', async () => {
    renderCard();
    const description = await screen.findByText(/X-API-Key/i);
    expect(description).toBeInTheDocument();
  });

  describe('when programs may have no sign-in', () => {
    const answer = (status: number) => Promise.resolve({ ok: status < 400, status });
    const show = (variant?: 'compact') => render(
      <I18nextProvider i18n={i18n}>
        <McpUrlCard requireOAuth variant={variant} />
      </I18nextProvider>,
    );

    it('says why there is no address, and whom to ask', async () => {
      viewer.user = { isPlatformAdmin: false };
      vi.stubGlobal('fetch', vi.fn(() => answer(404)));
      show();
      const note = await screen.findByTestId('mcp-oauth-off');
      expect(note).toHaveTextContent('OAuth sign-in is switched off on this server. Ask your server administrator');
      expect(note).not.toHaveTextContent('MCP_OAUTH_ENABLED');
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('takes the word of a server that says it is off, without asking the address', async () => {
      viewer.user = { isPlatformAdmin: false };
      server.features = { mcpOAuth: false };
      const fetchMock = vi.fn(() => answer(404));
      vi.stubGlobal('fetch', fetchMock);
      show();
      expect(await screen.findByTestId('mcp-oauth-off')).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('shows and asks nothing on the sign-in page of a server that says it is off', async () => {
      server.features = { mcpOAuth: false };
      const fetchMock = vi.fn(() => answer(404));
      vi.stubGlobal('fetch', fetchMock);
      const { container } = show('compact');
      await waitFor(() => expect(useFeaturesStore.getState().loaded).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(container).toBeEmptyDOMElement();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      ['says that it is on', { mcpOAuth: true }],
      ['is older and does not say', { billing: true }],
      ['did not say what it has', 'unreadable' as const],
    ])('asks the address of a server that %s', async (_what, features) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      server.features = features;
      const fetchMock = vi.fn((_url: string) => answer(200));
      vi.stubGlobal('fetch', fetchMock);
      show();
      expect(await screen.findByText(/\/api\/v1\/mcp\/sse$/)).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\.well-known\/oauth-authorization-server$/);
    });

    it('names the setting to an administrator of the server', async () => {
      viewer.user = { isPlatformAdmin: true };
      vi.stubGlobal('fetch', vi.fn(() => answer(404)));
      show();
      expect(await screen.findByTestId('mcp-oauth-off')).toHaveTextContent('MCP_OAUTH_ENABLED=true');
    });

    it.each([
      ['the server is down', () => answer(503)],
      ['there is no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ])('does not claim that it is switched off when %s, and asks again on Retry', async (_what, failed) => {
      const fetchMock = vi.fn(failed as () => Promise<unknown>);
      vi.stubGlobal('fetch', fetchMock);
      show();
      const retry = await screen.findByTestId('mcp-oauth-error-retry');
      expect(screen.queryByTestId('mcp-oauth-off')).toBeNull();
      fetchMock.mockImplementation(() => answer(200));
      fireEvent.click(retry);
      expect(await screen.findByText(/\/api\/v1\/mcp\/sse$/)).toBeInTheDocument();
      expect(screen.queryByTestId('mcp-oauth-error')).toBeNull();
    });

    it.each([404, 503])('says nothing on the sign-in page (%i)', async (status) => {
      const fetchMock = vi.fn(() => answer(status));
      vi.stubGlobal('fetch', fetchMock);
      const { container } = show('compact');
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(container).toBeEmptyDOMElement();
    });
  });
});
