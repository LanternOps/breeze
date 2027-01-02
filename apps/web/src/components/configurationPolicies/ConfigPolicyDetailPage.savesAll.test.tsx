import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Two tabs leave out a value that is the one of the link they know, and the API
// then keeps what is stored. What the form shows must still be what is saved.
const { authState } = vi.hoisted(() => ({
  authState: {
    user: { id: 'u-1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } as Record<string, unknown> | null,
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
import { createPolicyServer, type PolicyServer } from './lostAnswerTestUtils';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { i18n } from '../../lib/i18n';

const POLICY = '10000000-0000-4000-8000-0000000000aa';
type Settings = Record<string, unknown>;
let server: PolicyServer;
const link = (featureType: string, inlineSettings: Settings) => ({
  id: `link-${featureType}`, featureType, featurePolicyId: null, inlineSettings, updatedAt: '2026-01-01T00:00:00.000Z',
});
const saveButton = () => within(screen.getByTestId('feature-tab-footer')).getByRole('button', { name: /^(Save|Saving)/ });
const saved = () =>
  waitFor(() => expect(vi.mocked(showToast).mock.calls.map(([t]) => t.message)).toEqual(['Saved']));
const stored = () => server.links[POLICY]?.[0]?.inlineSettings as Settings;
const lastBody = () => server.writes().at(-1)!.body!.inlineSettings as Settings;
const saveMine = async () => fireEvent.click(await screen.findByTestId('config-policy-save-mine'));

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await i18n.changeLanguage('en');
  useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Acme' }] as never, currentOrgId: 'org-a' });
});
afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

async function open(feature: string, settings?: Settings) {
  server = createPolicyServer({
    policies: [{ id: POLICY, name: 'Workstations', status: 'inactive', orgId: null, partnerId: 'p-1', parentPolicyId: null }],
    links: { [POLICY]: settings ? [link(feature, settings)] : [] },
  });
  vi.mocked(fetchWithAuth).mockImplementation((url, init) => server.fetch(url, init));
  window.history.replaceState(null, '', `/configuration-policies/${POLICY}#${feature}`);
  render(<ConfigPolicyDetailPage policyId={POLICY} />);
  await waitFor(() => expect(server.calls.some((c) => c.url.endsWith('/features'))).toBe(true));
  await screen.findByTestId('feature-tab-footer');
  await act(async () => {});
}

describe('Remote access: If no one can respond', () => {
  const noAnswer = () => screen.getByTestId('remote-access-consent-unavailable') as HTMLSelectElement;
  const ASKS = { sessionPromptMode: 'consent', webrtcDesktop: true, vncRelay: false };

  it('a first save that somebody else preceded: the second Save stores the own value', async () => {
    await open('remote_access');
    fireEvent.change(screen.getByTestId('remote-access-session-prompt-mode'), { target: { value: 'consent' } });
    server.links[POLICY] = [link('remote_access', { ...ASKS, consentUnavailableBehavior: 'proceed' })];
    fireEvent.click(saveButton());
    await screen.findByTestId('feature-tab-error');
    expect(noAnswer().value).toBe('block');
    fireEvent.click(saveButton());
    await saved();
    expect(stored().consentUnavailableBehavior).toBe('block');
  });

  it('Save mine anyway stores the value the form shows', async () => {
    await open('remote_access', { ...ASKS, consentUnavailableBehavior: 'proceed' });
    server.changeLink(POLICY, 'remote_access', { consentUnavailableBehavior: 'block' });
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored().consentUnavailableBehavior).toBe('proceed');
    expect(noAnswer().value).toBe('proceed');
  });

  it('a value that nobody chose stays not chosen, also in the save after that', async () => {
    await open('remote_access', ASKS);
    server.changeLink(POLICY, 'remote_access', { vncRelay: true });
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored()).toMatchObject({ vncRelay: false });
    expect(stored()).not.toHaveProperty('consentUnavailableBehavior');
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());
    await waitFor(() => expect(server.writes()).toHaveLength(2));
    expect(stored()).not.toHaveProperty('consentUnavailableBehavior');
  });

  it('removed by somebody else: the value the form shows goes with the new save', async () => {
    await open('remote_access', { ...ASKS, consentUnavailableBehavior: 'proceed' });
    server.links[POLICY] = [];
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored().consentUnavailableBehavior).toBe('proceed');
  });

  it('removed by somebody else, and never chosen: not recorded as chosen', async () => {
    await open('remote_access', ASKS);
    server.links[POLICY] = [];
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored()).not.toHaveProperty('consentUnavailableBehavior');
  });

  it('the stored settings cannot be read: Save mine anyway sends all that the form shows', async () => {
    await open('remote_access', { ...ASKS, consentUnavailableBehavior: 'proceed' });
    server.changeLink(POLICY, 'remote_access', { consentUnavailableBehavior: 'block' });
    server.readsDown = true;
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored().consentUnavailableBehavior).toBe('proceed');
  });
});

describe('Monitors: the check interval', () => {
  const interval = () => screen.getByTestId('monitors-tab-check-interval') as HTMLInputElement;
  const NONE = { items: [], inheritance: 'cumulative' };

  it('a first save that somebody else preceded: the second Save stores the own interval', async () => {
    await open('monitors');
    fireEvent.change(interval(), { target: { value: '90' } });
    server.links[POLICY] = [link('monitors', { ...NONE, checkIntervalSeconds: 300 })];
    fireEvent.click(saveButton());
    await screen.findByTestId('feature-tab-error');
    expect(interval().value).toBe('90');
    fireEvent.click(saveButton());
    await saved();
    expect(stored().checkIntervalSeconds).toBe(90);
  });

  it('Save mine anyway stores the interval the form shows', async () => {
    await open('monitors', { ...NONE, checkIntervalSeconds: 120 });
    server.changeLink(POLICY, 'monitors', { checkIntervalSeconds: 300 });
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored().checkIntervalSeconds).toBe(120);
    expect(interval().value).toBe('120');
  });

  it('somebody else set one where the form shows the default: Save mine anyway stores the default', async () => {
    await open('monitors', NONE);
    const shown = interval().value;
    server.changeLink(POLICY, 'monitors', { checkIntervalSeconds: 300 });
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored().checkIntervalSeconds).toBe(Number(shown));
  });

  it('an interval that nobody chose stays not chosen', async () => {
    await open('monitors', NONE);
    server.changeLink(POLICY, 'monitors', { inheritance: 'replace' });
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored().inheritance).toBe('cumulative');
    expect(lastBody()).not.toHaveProperty('checkIntervalSeconds');
  });

  it('removed by somebody else: the interval goes with the new save', async () => {
    await open('monitors', { ...NONE, checkIntervalSeconds: 120 });
    server.links[POLICY] = [];
    fireEvent.click(saveButton());
    await saveMine();
    await saved();
    expect(stored().checkIntervalSeconds).toBe(120);
  });
});

describe('Monitors: a Remove that was not done', () => {
  const ITEMS = { items: [{ monitorId: '20000000-0000-4000-8000-000000000001', enabled: true }], inheritance: 'cumulative' };
  const remove = async () => {
    fireEvent.click(within(screen.getByTestId('feature-tab-footer')).getByRole('button', { name: /^Remove/ }));
    fireEvent.click(await screen.findByTestId('feature-tab-remove-confirm'));
  };
  const error = () => screen.findByTestId('feature-tab-error');
  const attached = () => screen.queryAllByTestId(/^monitors-tab-item-detach-/).length;

  it('lost before the server: says that the settings were not removed', async () => {
    await open('monitors', ITEMS);
    server.writeFaults = ['lostBefore'];
    await remove();
    expect(await error()).toHaveTextContent('the settings are still stored');
    expect(document.body).not.toHaveTextContent('what is stored is still without your change');
    expect(attached()).toBe(1);
  });

  it('lost after it: removed, and said as such', async () => {
    await open('monitors', ITEMS);
    server.writeFaults = ['lostAfter'];
    await remove();
    await waitFor(() => expect(vi.mocked(showToast).mock.calls.map(([t]) => t.message)).toEqual(['Removed from this policy']));
    expect(attached()).toBe(0);
  });

  it('somebody else removed them already: nothing is sent, and it is said as done', async () => {
    await open('monitors', ITEMS);
    server.links[POLICY] = [];
    await remove();
    await waitFor(() => expect(vi.mocked(showToast).mock.calls.map(([t]) => t.message)).toEqual(['Removed from this policy']));
    expect(server.writes()).toEqual([]);
    expect(attached()).toBe(0);
  });

  it('the check is refused: says that it is not known', async () => {
    await open('monitors', ITEMS);
    let release!: () => void;
    server.writeFaults = [new Promise<void>((_resolve, reject) => { release = () => reject(new TypeError('Failed to fetch')); })];
    await remove();
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    // The read before the Remove was answered, the one after it is refused.
    server.featuresRefused = 403;
    await act(async () => release());
    expect(await error()).toHaveTextContent('it is not known whether the settings were removed');
  });

  it('somebody else changed them meanwhile: shows what is stored, and keeps nothing unsaved', async () => {
    await open('monitors', ITEMS);
    let release!: () => void;
    server.writeFaults = [new Promise<void>((_resolve, reject) => { release = () => reject(new TypeError('Failed to fetch')); })];
    await remove();
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    server.links[POLICY][0].inlineSettings = ITEMS;
    server.changeLink(POLICY, 'monitors', { inheritance: 'replace' });
    await act(async () => release());
    expect(await error()).toHaveTextContent('The settings are still stored, and somebody else changed them');
    expect(attached()).toBe(1);
    expect(screen.getByTestId('monitors-tab-inheritance-replace')).toBeChecked();
  });
});
