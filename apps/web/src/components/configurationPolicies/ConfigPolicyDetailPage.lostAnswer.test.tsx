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
vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));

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
/** Retry, once the check has failed: while it reads, the button waits. */
const retryWorks = async (testId: string) => {
  await waitFor(() => expect(screen.getByTestId(testId)).not.toHaveAttribute('aria-disabled'));
  return screen.getByTestId(testId);
};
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
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('the policy is not in the list yet');
    expect(shown(/the policy is not in the list yet/)).toBe(1);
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
    await retryWorks('config-policy-not-known-retry');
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
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('the policy is not in the list yet');
    expect(window.location.pathname).toBe('/configuration-policies/new');
  });
});

describe('it is still not known whether the policy exists', () => {
  const locked = () => screen.getByTestId('config-policy-draft-locked');
  const retry = () => screen.findByTestId('config-policy-draft-locked-retry');
  const name = () => screen.getByTestId('config-policy-create-name');
  const creates = () => posts(/^\/configuration-policies$/);

  it('the check is refused: no second policy is made, however often Save is pressed', async () => {
    server.writeFaults = ['lostAfter'];
    await openNew();
    server.readsRefused = 403;
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('it is not known whether the policy was created');
    for (const _ of [1, 2]) {
      const looked = server.calls.length;
      fireEvent.click(saveButton());
      await waitFor(() => expect(server.calls.length).toBeGreaterThan(looked));
      expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('it is not known whether the policy was created');
      await waitFor(() => expect(saveButton()).toBeEnabled());
    }
    expect(creates()).toHaveLength(1);
    expect(name()).toBeDisabled();
    server.readsRefused = 0;
    fireEvent.click(saveButton());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(server.policies).toHaveLength(1);
    expect(creates()).toHaveLength(1);
  });

  /** The answer was lost, the check failed, and the person went to another feature. */
  async function leftTheFeature(fault: 'lostBefore' | 'lostAfter') {
    server.writeFaults = [fault];
    await openNew();
    server.readsDown = true;
    fireEvent.click(saveButton());
    await retryWorks('config-policy-not-known-retry');
    // One Retry at a time: while the feature checks, the header only says why.
    expect(screen.queryByTestId('config-policy-draft-locked-retry')).toBeNull();
    act(() => {
      window.location.hash = '#helper';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    const leave = screen.queryByTestId('config-policy-discard-confirm');
    if (leave) fireEvent.click(leave);
    await waitFor(() => expect(screen.queryByTestId('config-policy-not-known')).toBeNull());
  }

  it('Retry beside the locked fields: the page goes on with the policy it finds, and says so once', async () => {
    await leftTheFeature('lostAfter');
    const button = await retry();
    expect(button).toBeEnabled();
    expect(name()).toBeDisabled();
    fireEvent.click(button);
    await waitFor(() => expect(locked()).toHaveTextContent('The check got no answer either'));
    expect(screen.getByTestId('config-policy-draft-locked-retry')).toBe(button);
    server.readsDown = false;
    fireEvent.click(button);
    await waitFor(() => expect(window.location.pathname).toBe(`/configuration-policies/${server.policies[0].id}`));
    expect(toasts('success')).toEqual(['Saved as Inactive. It applies to no device yet.']);
    expect(creates()).toHaveLength(1);
  });

  it('the browser is back online: the check finds no policy, and the fields can be used again', async () => {
    await leftTheFeature('lostBefore');
    await retry();
    server.readsDown = false;
    act(() => void window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(name()).toBeEnabled());
    expect(locked()).toHaveTextContent('the policy is not in the list yet');
    expect(shown(/the policy is not in the list yet/)).toBe(1);
    expect(screen.queryByTestId('config-policy-draft-locked-retry')).toBeNull();
    expect(toasts('error')).toEqual([]);
    expect(creates()).toHaveLength(1);
  });

  it('Retry keeps the focus while it checks, and the name gets it when the fields are free', async () => {
    await leftTheFeature('lostBefore');
    const button = await retry();
    button.focus();
    server.readsDown = false;
    let release!: () => void;
    server.readGate = new Promise<void>((resolve) => { release = resolve; });
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
    expect(button).toHaveFocus();
    expect(locked()).toHaveTextContent('The check got no answer either');
    await act(async () => release());
    await waitFor(() => expect(name()).toHaveFocus());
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
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('what is stored is still without your change');
    await waitFor(() => expect(screen.getByTestId('feature-tab-error')).toHaveFocus());
    expect(shown(/what is stored is still without your change/)).toBe(1);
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
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('what is stored is still without your change');
    expect(toasts('success')).toEqual([]);
    expect(retention().value).toBe('60');
  });

  it('the check fails too: Retry and the return to the window repeat it', async () => {
    await openPolicy();
    server.writeFaults = ['lostAfter'];
    server.readsDown = true;
    fireEvent.change(retention(), { target: { value: '60' } });
    fireEvent.click(saveButton());
    fireEvent.click(await retryWorks('config-policy-not-known-retry'));
    await retryWorks('config-policy-not-known-retry');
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

describe('somebody else changed the settings before a later save', () => {
  const perCycle = () => screen.getAllByRole('spinbutton')[1] as HTMLInputElement;
  const question = () => screen.findByTestId('config-policy-save-question');
  const unsaved = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  /** They set the retention to 60 while this person edits the events per cycle. */
  async function bothEdit() {
    await openPolicy([eventLogLink()]);
    fireEvent.change(perCycle(), { target: { value: '250' } });
    server.changeLink(POLICY, 'event_log', { retentionDays: 60 });
    fireEvent.click(saveButton());
  }
  const stored = () => server.links[POLICY][0]?.inlineSettings as typeof EVENT_LOG;

  it('sends nothing, and names what changed', async () => {
    await bothEdit();
    expect(await question()).toHaveTextContent('Somebody else changed these settings while you were editing');
    expect(screen.getByTestId('config-policy-save-question-names')).toHaveTextContent(/^Retention \(days\)$/);
    expect(featureWrites()).toEqual([]);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('unchanged: saves without a question, also a second time', async () => {
    await openPolicy([eventLogLink()]);
    for (const value of ['250', '260']) {
      fireEvent.change(perCycle(), { target: { value } });
      fireEvent.click(saveButton());
      await waitFor(() => expect(stored().maxEventsPerCycle).toBe(Number(value)));
      await waitFor(() => expect(saveButton()).toBeEnabled());
    }
    expect(screen.queryByTestId('config-policy-save-question')).toBeNull();
    expect(featureWrites()).toEqual(['PATCH', 'PATCH']);
    expect(unsaved()).toBe(false);
  });

  it('Load the saved settings drops the own changes, and the next save asks nothing', async () => {
    await bothEdit();
    await question();
    fireEvent.click(screen.getByTestId('config-policy-load-saved'));
    await waitFor(() => expect(retention().value).toBe('60'));
    expect(perCycle().value).toBe('100');
    expect(featureWrites()).toEqual([]);
    expect(unsaved()).toBe(false);
    await waitFor(() => expect(saveButton()).toHaveFocus());
    fireEvent.change(perCycle(), { target: { value: '300' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(stored()).toMatchObject({ retentionDays: 60, maxEventsPerCycle: 300 }));
    expect(screen.queryByTestId('config-policy-save-question')).toBeNull();
  });

  it('Save mine anyway saves the form, once', async () => {
    await bothEdit();
    await question();
    const mine = screen.getByTestId('config-policy-save-mine');
    fireEvent.click(mine);
    fireEvent.click(mine);
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(stored()).toMatchObject({ retentionDays: 30, maxEventsPerCycle: 250 });
    expect(featureWrites()).toEqual(['PATCH']);
    await waitFor(() => expect(unsaved()).toBe(false));
  });

  it('Escape keeps the form, unsaved', async () => {
    await bothEdit();
    await question();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(screen.queryByTestId('config-policy-save-question')).toBeNull();
    expect(saveButton()).toHaveFocus();
    expect(perCycle().value).toBe('250');
    expect(featureWrites()).toEqual([]);
    expect(toasts('success')).toEqual([]);
    expect(unsaved()).toBe(true);
  });

  it('the read fails: says so, and lets the person try again or save', async () => {
    await openPolicy([eventLogLink()]);
    fireEvent.change(perCycle(), { target: { value: '250' } });
    server.readsDown = true;
    fireEvent.click(saveButton());
    expect(await question()).toHaveTextContent('The saved settings could not be read');
    fireEvent.click(screen.getByTestId('config-policy-read-again'));
    await question();
    expect(featureWrites()).toEqual([]);
    fireEvent.click(screen.getByTestId('config-policy-save-mine'));
    await waitFor(() => expect(stored().maxEventsPerCycle).toBe(250));
    expect(toasts('success')).toEqual(['Saved']);
  });

  it('the second read comes back: saves without a further question', async () => {
    await openPolicy([eventLogLink()]);
    fireEvent.change(perCycle(), { target: { value: '250' } });
    server.readsDown = true;
    fireEvent.click(saveButton());
    await question();
    server.readsDown = false;
    fireEvent.click(screen.getByTestId('config-policy-read-again'));
    await waitFor(() => expect(stored().maxEventsPerCycle).toBe(250));
    expect(screen.queryByTestId('config-policy-save-question')).toBeNull();
  });

  it('removed meanwhile: Save mine makes it again', async () => {
    await openPolicy([eventLogLink()]);
    fireEvent.change(perCycle(), { target: { value: '250' } });
    server.links[POLICY] = [];
    fireEvent.click(saveButton());
    expect(await question()).toHaveTextContent('The settings were removed from this policy');
    fireEvent.click(screen.getByTestId('config-policy-save-mine'));
    await waitFor(() => expect(stored()?.maxEventsPerCycle).toBe(250));
    expect(featureWrites()).toEqual(['POST']);
  });

  it('removed meanwhile: Load shows the defaults as not set', async () => {
    await openPolicy([eventLogLink({ retentionDays: 90 })]);
    server.links[POLICY] = [];
    fireEvent.click(saveButton());
    await question();
    fireEvent.click(screen.getByTestId('config-policy-load-saved'));
    await waitFor(() => expect(badge('Not set')).toBeInTheDocument());
    expect(retention().value).toBe('30');
  });

  it('a slow read: Save works meanwhile, and a second press starts nothing', async () => {
    await openPolicy([eventLogLink()]);
    let release!: () => void;
    server.readGate = new Promise<void>((resolve) => { release = resolve; });
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toHaveTextContent('Saving'));
    fireEvent.click(saveButton());
    await act(async () => release());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    expect(featureWrites()).toEqual(['PATCH']);
  });
});

describe('leaving, and the keyboard', () => {
  it('what is not known is read out at once', async () => {
    await openPolicy();
    server.writeFaults = ['lostAfter'];
    server.readsDown = true;
    fireEvent.click(saveButton());
    const notice = await screen.findByTestId('config-policy-not-known');
    expect(within(notice).getAllByRole('alert')[0]).toHaveTextContent('it is not known whether this was saved');
  });

  it('nothing is sent any more when the person left while the page was reading', async () => {
    serve(createPolicyServer({ policies: [{ ...policyRow }], links: { [POLICY]: [eventLogLink()] } }));
    window.history.replaceState(null, '', `/configuration-policies/${POLICY}#event_log`);
    const { unmount } = render(<ConfigPolicyDetailPage policyId={POLICY} />);
    await waitFor(() => expect(badge('Set here')).toBeInTheDocument());
    await act(async () => {});
    let release!: () => void;
    server.readGate = new Promise<void>((resolve) => { release = resolve; });
    fireEvent.click(saveButton());
    unmount();
    await act(async () => release());
    await act(async () => {});
    expect(featureWrites()).toEqual([]);
  });

  it('the own save that arrived late is not somebody else', async () => {
    await openPolicy([eventLogLink()]);
    server.writeFaults = ['lostBefore'];
    fireEvent.change(retention(), { target: { value: '60' } });
    fireEvent.click(saveButton());
    expect(await screen.findByTestId('feature-tab-error')).toHaveTextContent('what is stored is still without your change');
    server.changeLink(POLICY, 'event_log', { retentionDays: 60 });
    fireEvent.change(retention(), { target: { value: '70' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(storedRetention()).toBe(70));
    expect(screen.queryByTestId('config-policy-save-question')).toBeNull();
  });

  it('Retry keeps the focus while it reads, and Save gets it afterwards', async () => {
    await openPolicy();
    server.writeFaults = ['lostAfter'];
    server.readsDown = true;
    fireEvent.click(saveButton());
    const retry = await retryWorks('config-policy-not-known-retry');
    retry.focus();
    let release!: () => void;
    server.readGate = new Promise<void>((resolve) => { release = resolve; });
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toHaveAttribute('aria-disabled', 'true'));
    expect(retry).toHaveFocus();
    server.readsDown = false;
    await act(async () => release());
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
    await waitFor(() => expect(saveButton()).toHaveFocus());
  });

  it('the line over the locked fields is read out', async () => {
    server.writeFaults = ['lostAfter'];
    await openNew();
    expect(screen.queryByTestId('config-policy-draft-locked')).toBeNull();
    server.readsDown = true;
    fireEvent.click(saveButton());
    const line = await screen.findByTestId('config-policy-draft-locked');
    expect(within(line).getByRole('alert')).toHaveTextContent('locked until it is known');
  });

  it('what a policy was created with is locked while that is not known', async () => {
    server.writeFaults = ['lostAfter'];
    await openNew();
    server.readsDown = true;
    fireEvent.click(saveButton());
    await retryWorks('config-policy-not-known-retry');
    expect(screen.getByTestId('config-policy-create-name')).toBeDisabled();
    expect(screen.getByTestId('config-policy-draft-locked')).toHaveTextContent('locked until it is known');
    server.readsDown = false;
    act(() => void window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(toasts('success')).toEqual(['Saved']));
  });
});
