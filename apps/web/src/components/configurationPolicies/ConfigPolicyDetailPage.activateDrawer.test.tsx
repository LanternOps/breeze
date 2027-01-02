import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Activate drawer of a policy that does not exist yet, when its create gets
// no answer.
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

const dontApply = () => screen.getByTestId('config-policy-activation-dont-apply');
const activate = () => screen.getByTestId('config-policy-activation-activate');
const notice = () => screen.findByTestId('config-policy-not-known');
const retry = () => screen.findByTestId('config-policy-not-known-retry');
const creates = () => posts(/^\/configuration-policies$/);
const statusOf = () => server.policies[0]?.status;

/** The drawer of a new policy, with All organizations chosen. */
async function openDrawer() {
  window.history.replaceState(null, '', '/configuration-policies/new#event_log');
  render(<ConfigPolicyDetailPage />);
  fireEvent.change(await screen.findByTestId('config-policy-create-name'), { target: { value: 'Workstations' } });
  fireEvent.click(screen.getByTestId('config-policy-activate'));
  fireEvent.click(await screen.findByTestId('applies-to-all-orgs'));
  await waitFor(() => expect(activate()).toBeEnabled());
}

describe('the Activate drawer, when the create got no answer', () => {
  it('lost after the server: goes on with the policy that was made', async () => {
    await openDrawer();
    server.writeFaults = ['lostAfter'];
    fireEvent.click(activate());
    await waitFor(() => expect(statusOf()).toBe('active'));
    expect(creates()).toHaveLength(1);
  });

  it('lost before the server: says once that nothing was created', async () => {
    await openDrawer();
    server.writeFaults = ['lostBefore'];
    fireEvent.click(activate());
    expect(await screen.findByTestId('config-policy-activation-error')).toHaveTextContent('the policy was not created');
    expect(shown(/the policy was not created/)).toBe(1);
    expect(toasts('error')).toEqual([]);
    expect(activate()).toBeEnabled();
  });

  it('refused: the reason, and no check', async () => {
    await openDrawer();
    server.writeFaults = ['refused'];
    fireEvent.click(dontApply());
    expect(await screen.findByTestId('config-policy-activation-error')).toHaveTextContent('The server says no');
    expect(server.calls.filter((c) => c.url.startsWith('/configuration-policies?'))).toEqual([]);
  });

  it('a slow answer: the buttons wait, and one policy is made', async () => {
    await openDrawer();
    let release!: () => void;
    server.writeFaults = [new Promise<void>((resolve) => { release = resolve; })];
    fireEvent.click(activate());
    await waitFor(() => expect(activate()).toBeDisabled());
    fireEvent.click(activate());
    await act(async () => release());
    await waitFor(() => expect(statusOf()).toBe('active'));
    expect(creates()).toHaveLength(1);
  });

  it('the check fails too: both buttons wait with the reason, and the browser back online goes on', async () => {
    await openDrawer();
    const region = within(screen.getByTestId('config-policy-activation')).getByRole('status');
    expect(region).toBeEmptyDOMElement();
    server.writeFaults = ['lostAfter'];
    server.readsDown = true;
    fireEvent.click(activate());
    await retry();
    expect(await notice()).toContainElement(region);
    for (const button of [activate(), dontApply()]) {
      expect(button).not.toBeDisabled();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription(/it is not known whether the policy was created.*The buttons here wait/);
      fireEvent.click(button);
    }
    expect(creates()).toHaveLength(1);
    expect(screen.getByTestId('applies-to-all-orgs')).toBeDisabled();
    expect(screen.queryByTestId('config-policy-draft-locked-retry')).toBeNull();
    server.readsDown = false;
    act(() => void window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(statusOf()).toBe('active'));
    expect(creates()).toHaveLength(1);
  });

  it("Retry: Don't apply yet goes on too, and says so once", async () => {
    await openDrawer();
    server.writeFaults = ['lostAfter'];
    server.readsDown = true;
    fireEvent.click(dontApply());
    fireEvent.click(await retry());
    await waitFor(async () => expect(await retry()).not.toHaveAttribute('aria-disabled'));
    server.readsDown = false;
    fireEvent.click(await retry());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved as Inactive. It applies to no device yet.']));
    expect(statusOf()).toBe('inactive');
    expect(creates()).toHaveLength(1);
  });

  it('closed while it waits: nothing is activated later, and the header offers the check', async () => {
    await openDrawer();
    server.writeFaults = ['lostAfter'];
    server.readsDown = true;
    fireEvent.click(activate());
    await retry();
    fireEvent.click(within(screen.getByTestId('config-policy-applies-to-drawer')).getByRole('button', { name: 'Close' }));
    const inHeader = await screen.findByTestId('config-policy-draft-locked-retry');
    server.readsDown = false;
    fireEvent.click(inHeader);
    await waitFor(() => expect(window.location.pathname).toBe(`/configuration-policies/${server.policies[0].id}`));
    await act(async () => {});
    expect(statusOf()).toBe('inactive');
    expect(creates()).toHaveLength(1);
  });

  it('closed while the check is on its way: nothing is activated', async () => {
    await openDrawer();
    server.writeFaults = ['lostAfter'];
    let release!: () => void;
    server.readGate = new Promise<void>((resolve) => { release = resolve; });
    fireEvent.click(activate());
    await notice();
    fireEvent.click(within(screen.getByTestId('config-policy-applies-to-drawer')).getByRole('button', { name: 'Close' }));
    await act(async () => release());
    await waitFor(() => expect(window.location.pathname).toBe(`/configuration-policies/${server.policies[0].id}`));
    await act(async () => {});
    expect(statusOf()).toBe('inactive');
  });

  it('the keyboard goes on at the button that was pressed', async () => {
    await openDrawer();
    server.writeFaults = ['lostBefore'];
    server.readsDown = true;
    fireEvent.click(activate());
    (await retry()).focus();
    server.readsDown = false;
    fireEvent.click(await retry());
    await screen.findByTestId('config-policy-activation-error');
    await waitFor(() => expect(activate()).toHaveFocus());
  });
});
