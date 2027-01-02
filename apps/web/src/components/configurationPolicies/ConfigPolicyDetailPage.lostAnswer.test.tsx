import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The whole page with the real tabs, against an API that remembers: an answer
// that is lost before the server, after it, refused, or slow.
const { authState } = vi.hoisted(() => ({
  authState: {
    user: { id: 'u-1', permissions: [{ resource: 'devices', action: 'write' }], canManagePartnerWide: true } as Record<string, unknown> | null,
  },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: typeof authState) => unknown) => selector(authState),
}));
vi.mock('../../lib/authScope', () => {
  const claims = { scope: 'partner' as const, orgId: null, partnerId: 'p-1' };
  return { getJwtClaims: () => claims, useJwtClaims: () => ({ status: 'resolved' as const, claims }) };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import ConfigPolicyDetailPage from './ConfigPolicyDetailPage';
import { createPolicyServer, type PolicyServer } from './lostAnswerTestUtils';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { i18n } from '../../lib/i18n';

let server: PolicyServer;
const serve = (next: PolicyServer) => {
  server = next;
  vi.mocked(fetchWithAuth).mockImplementation((url, init) => server.fetch(url, init));
};
const toasts = (type: string) => vi.mocked(showToast).mock.calls.map(([t]) => t).filter((t) => t.type === type).map((t) => t.message);
const posts = (url: RegExp) => server.writes().filter((c) => c.method === 'POST' && url.test(c.url));
const saveButton = () => within(screen.getByTestId('feature-tab-footer')).getByRole('button', { name: /^(Save|Saving)/ });
const retention = () => screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
/** How often a text stands on the screen. */
const shown = (text: RegExp) => document.body.textContent!.match(new RegExp(text.source, 'g'))?.length ?? 0;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await i18n.changeLanguage('en');
  useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Acme' }] as never, currentOrgId: 'org-a' });
  serve(createPolicyServer());
});
afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

async function openNew() {
  window.history.replaceState(null, '', '/configuration-policies/new#event_log');
  render(<ConfigPolicyDetailPage />);
  fireEvent.change(await screen.findByTestId('config-policy-create-name'), { target: { value: 'Workstations' } });
  await waitFor(() => expect(retention().value).toBe('30'));
  fireEvent.change(retention(), { target: { value: '60' } });
}

describe('creating a policy without an answer', () => {
  it.each(['lostAfter', 'gateway'] as const)('%s: goes on with the policy that was made, and makes no second one', async (fault) => {
    server.writeFaults = [fault];
    await openNew();
    fireEvent.click(saveButton());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(server.policies).toHaveLength(1);
    expect(posts(/^\/configuration-policies$/)).toHaveLength(1);
    expect(server.links[String(server.policies[0].id)]).toHaveLength(1);
    expect(toasts('error')).toEqual([]);
    expect(window.location.pathname).toBe(`/configuration-policies/${server.policies[0].id}`);
  });

  it('lost before the server: says once that nothing was created, and a second press creates one', async () => {
    server.writeFaults = ['lostBefore'];
    await openNew();
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('the policy was not created');
    expect(shown(/the policy was not created/)).toBe(1);
    expect(toasts('error')).toEqual([]);
    expect(retention().value).toBe('60');
    fireEvent.click(saveButton());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(server.policies).toHaveLength(1);
  });

  it('refused: the reason stands there once, and nothing is read', async () => {
    server.writeFaults = ['refused'];
    await openNew();
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('The server says no');
    await waitFor(() => expect(screen.getByTestId('feature-tab-error')).toHaveFocus());
    expect(shown(/The server says no/)).toBe(1);
    expect(toasts('error')).toEqual([]);
    expect(server.calls.filter((c) => c.url.startsWith('/configuration-policies?'))).toEqual([]);
  });

  it('slow: a second press does nothing, and one policy is made', async () => {
    let release!: () => void;
    server.writeFaults = [new Promise<void>((resolve) => { release = resolve; })];
    await openNew();
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toBeDisabled());
    expect(saveButton()).toHaveTextContent('Saving');
    fireEvent.click(saveButton());
    await act(async () => release());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(server.policies).toHaveLength(1);
  });

  it('the check fails too: Save waits with the reason, and goes on when the browser is online again', async () => {
    server.writeFaults = ['lostAfter'];
    await openNew();
    server.readsDown = true;
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('config-policy-not-known-retry')).toBeInTheDocument();
    const waiting = saveButton();
    expect(waiting).not.toBeDisabled();
    expect(waiting).toHaveAttribute('aria-disabled', 'true');
    expect(waiting).toHaveAccessibleDescription(/it is not known whether this was saved/);
    fireEvent.click(waiting);
    expect(posts(/./)).toHaveLength(1);
    server.readsDown = false;
    act(() => void window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(server.policies).toHaveLength(1);
    expect(screen.queryByTestId('config-policy-not-known')).toBeNull();
  });

  it('an older policy of the same name is not taken for the new one', async () => {
    serve(createPolicyServer({
      policies: [{ id: 'old', name: 'Workstations', status: 'inactive', orgId: null, partnerId: 'p-1', parentPolicyId: null, createdAt: '2020-01-01T00:00:00.000Z' }],
    }));
    server.writeFaults = ['lostBefore'];
    await openNew();
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('the policy was not created');
    expect(window.location.pathname).toBe('/configuration-policies/new');
  });
});
