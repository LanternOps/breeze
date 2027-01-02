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
import { createPolicyServer, EVENT_LOG, type PolicyServer } from './lostAnswerTestUtils';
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

const POLICY = '10000000-0000-4000-8000-0000000000aa';
const policyRow = { id: POLICY, name: 'Workstations', description: 'All desks', status: 'inactive', orgId: null, partnerId: 'p-1', parentPolicyId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const eventLogLink = (settings: Record<string, unknown> = {}) => ({
  id: 'link-e', featureType: 'event_log', featurePolicyId: null, inlineSettings: { ...EVENT_LOG, ...settings }, updatedAt: '2026-01-01T00:00:00.000Z',
});

async function openPolicy(links: Record<string, unknown>[] = []) {
  serve(createPolicyServer({ policies: [{ ...policyRow }], links: { [POLICY]: links } }));
  window.history.replaceState(null, '', `/configuration-policies/${POLICY}#event_log`);
  render(<ConfigPolicyDetailPage policyId={POLICY} />);
  await waitFor(() => expect(retention().value).toBe(String((links[0]?.inlineSettings as typeof EVENT_LOG | undefined)?.retentionDays ?? 30)));
  // Both first reads (the policy and its features) fill the form.
  await waitFor(() => expect(server.calls.some((c) => c.url.endsWith('/features'))).toBe(true));
  await act(async () => {});
}
const featureWrites = () => server.writes().map((c) => c.method);
const storedRetention = () => (server.links[POLICY][0]?.inlineSettings as typeof EVENT_LOG | undefined)?.retentionDays;
const badge = (text: string) => within(screen.getByTestId('config-policy-feature-panel')).getByText(text);

describe('saving a feature without an answer', () => {
  it.each(['lostAfter', 'gateway'] as const)('%s on the first save: the page sees that it was saved', async (fault) => {
    await openPolicy();
    server.writeFaults = [fault];
    fireEvent.change(retention(), { target: { value: '60' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(toasts('error')).toEqual([]);
    expect(screen.queryByTestId('feature-tab-error')).toBeNull();
    expect(badge('Set here')).toBeInTheDocument();
    // The next save changes that link.
    fireEvent.change(retention(), { target: { value: '90' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(storedRetention()).toBe(90));
    expect(featureWrites()).toEqual(['POST', 'PATCH']);
  });

  it('lost before the server: says once that it was not saved, and the next press saves', async () => {
    await openPolicy();
    server.writeFaults = ['lostBefore'];
    fireEvent.change(retention(), { target: { value: '60' } });
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('your change was not saved');
    await waitFor(() => expect(screen.getByTestId('feature-tab-error')).toHaveFocus());
    expect(shown(/your change was not saved/)).toBe(1);
    expect(toasts('error')).toEqual([]);
    expect(retention().value).toBe('60');
    fireEvent.click(saveButton());
    await waitFor(() => expect(storedRetention()).toBe(60));
  });

  it('refused: as before, with the reason', async () => {
    await openPolicy();
    server.writeFaults = ['refused'];
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('The server says no');
    expect(toasts('error')).toEqual(['The server says no']);
  });

  it('already linked with the same settings: a success', async () => {
    await openPolicy();
    server.links[POLICY] = [eventLogLink({ retentionDays: 60 })];
    fireEvent.change(retention(), { target: { value: '60' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(document.body).not.toHaveTextContent('already linked');
    expect(toasts('error')).toEqual([]);
  });

  it('already linked with other settings: keeps what was chosen, says so once, and the next press saves it', async () => {
    await openPolicy();
    server.links[POLICY] = [eventLogLink({ retentionDays: 45 })];
    fireEvent.change(retention(), { target: { value: '60' } });
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('The saved settings differ from what you chose');
    await waitFor(() => expect(screen.getByTestId('feature-tab-error')).toHaveFocus());
    expect(shown(/The saved settings differ from what you chose/)).toBe(1);
    expect(document.body).not.toHaveTextContent('already linked');
    expect(toasts('error')).toEqual([]);
    expect(badge('Set here')).toBeInTheDocument();
    expect(retention().value).toBe('60');
    fireEvent.click(saveButton());
    await waitFor(() => expect(storedRetention()).toBe(60));
    expect(featureWrites()).toEqual(['POST', 'PATCH']);
  });

  it('a later save that was lost before the server is not called saved', async () => {
    await openPolicy([eventLogLink()]);
    server.writeFaults = ['lostBefore'];
    fireEvent.change(retention(), { target: { value: '60' } });
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('your change was not saved');
    expect(toasts('success')).toEqual([]);
    expect(retention().value).toBe('60');
  });

  it('the check fails too: Retry and the return to the window repeat it', async () => {
    await openPolicy();
    server.writeFaults = ['lostAfter'];
    server.readsDown = true;
    fireEvent.change(retention(), { target: { value: '60' } });
    fireEvent.click(saveButton());
    fireEvent.click(await screen.findByTestId('config-policy-not-known-retry'));
    expect(await screen.findByTestId('config-policy-not-known-retry')).toBeInTheDocument();
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
    server.readsDown = false;
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(featureWrites()).toEqual(['POST']);
  });

  it('a slow answer: Save works until it is there, and a second press sends nothing', async () => {
    await openPolicy();
    let release!: () => void;
    server.writeFaults = [new Promise<void>((resolve) => { release = resolve; })];
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toHaveTextContent('Saving'));
    fireEvent.click(saveButton());
    await act(async () => release());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(featureWrites()).toEqual(['POST']);
  });
});
