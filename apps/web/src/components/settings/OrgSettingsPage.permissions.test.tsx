import '@/lib/i18n';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** What a person who may read the settings of an organization, but not change all of them, is offered. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Acme' }], fetchOrganizations: vi.fn() };
  const useOrgStore = Object.assign((select?: (s: unknown) => unknown) => (select ? select(state) : state), { getState: () => state });
  return { useOrgStore };
});
const session = vi.hoisted(() => ({ scope: 'partner' }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: session.scope, orgId: null, partnerId: 'p-1' } }),
}));

// Each card is one button, so a test says which cards can be used. A card that locks its own fields is told `allowed`.
const card = vi.hoisted(() => (id: string) => () => {
  const Card = ({ allowed }: { allowed?: boolean }) => (
    <>
      {allowed === false && <p>You can view these settings but not change them.</p>}
      <button type="button" disabled={allowed === false} data-testid={id}>{id}</button>
    </>
  );
  return { default: Card, CallerVerificationPolicyForm: ({ readOnly }: { readOnly?: boolean }) => <button type="button" disabled={readOnly} data-testid={id}>{id}</button> };
});
vi.mock('./OrgDefaultsEditor', card('defaults'));
vi.mock('./OrgBrandingEditor', card('branding'));
vi.mock('./OrgNotificationSettings', card('notifications'));
vi.mock('./OrgAiProcessingToggle', card('ai-processing'));
vi.mock('../callerVerification/CallerVerificationPolicyForm', card('caller-verification'));
vi.mock('./aiModels/OrgModelDefaultsCard', card('model-defaults'));
vi.mock('./OrgAiBudgetSettings', card('ai-budget'));
vi.mock('./OrgAiApprovalTimeoutCard', card('ai-timeout'));
vi.mock('./OrgMlFeaturesCard', card('ml'));
vi.mock('./OrgAiDataPolicyCard', card('ai-data-policy'));
vi.mock('./OrgEventLogSettings', card('event-logs'));
vi.mock('./OrgRemoteAccessSettings', card('remote-access'));
vi.mock('./OrgAuditRetentionSettings', card('audit-retention'));
vi.mock('./OrgApprovalSecurityTab', () => ({ OrgApprovalSecurityTab: () => <div data-testid="approval-security" /> }));
vi.mock('../organizations/Pax8OrgTab', card('pax8'));
vi.mock('./orgDomains/OrgDomainsTab', card('domains'));

import { useAuthStore } from '../../stores/auth';
import OrgSettingsPage from './OrgSettingsPage';

const signIn = (grants: string[] | undefined, canManagePartnerWide = true) => useAuthStore.setState({
  user: { id: 'u-1', canManagePartnerWide, permissions: grants?.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});
const open = async (tab: string) => {
  window.history.replaceState({}, '', `/settings/organizations/org-1#${tab}`);
  render(<OrgSettingsPage orgId="org-1" />);
  await screen.findByTestId('org-settings-header');
};

beforeEach(() => {
  session.scope = 'partner';
  signIn(['organizations:read']);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => new Response(JSON.stringify(
    url.includes('effective-settings') ? { effective: {}, locked: [] }
      : url.includes('/orgs/organizations/org-1') ? { id: 'org-1', name: 'Acme', status: 'active', type: 'customer', createdAt: '2026-01-01T00:00:00Z', settings: {} }
        : { data: [] },
  ), { status: 200 }));
});

const CASES: Array<[tab: string, control: string, grant: string]> = [
  ['general', 'org-name-input', 'organizations:write'],
  ['general', 'org-type-select', 'organizations:write'],
  ['general', 'defaults', 'organizations:write'],
  ['branding', 'branding', 'organizations:write'],
  ['notifications', 'notifications', 'organizations:write'],
  ['security', 'ai-processing', 'organizations:write'],
  ['security', 'caller-verification', 'organizations:write'],
  ['ai', 'ai-budget', 'organizations:write'],
  ['ai', 'ai-timeout', 'organizations:write'],
  ['ai', 'ml', 'organizations:write'],
  ['ai', 'ai-data-policy', 'ai_agents:write'],
  ['event-logs', 'event-logs', 'orgs:write'],
];

const SENTENCE = 'You can view these settings but not change them.';
/** What its own routes ask for to read a tab, beyond the page's `organizations:read`. */
const TO_READ: Array<[tab: string, grants: string[]]> = [
  ['domains', ['*:*']],
  ['pax8', ['billing:manage']],
  ['approval-security', ['users:read']],
  ['remote-access', ['sites:read', 'devices:read']],
  ['event-logs', ['orgs:read']],
  ['audit-retention', ['audit:read']],
];

describe('OrgSettingsPage for a person who may read but not change', () => {
  it.each(CASES)('%s: %s can be used only with %s', async (tab, control, grant) => {
    signIn(['organizations:read', 'orgs:read']);
    await open(tab);
    for (const el of await screen.findAllByTestId(control)) expect(el).toBeDisabled();
    expect(screen.getAllByText('You can view these settings but not change them.').length).toBeGreaterThan(0);
    cleanup();
    signIn(['organizations:read', 'orgs:read', grant]);
    await open(tab);
    for (const el of await screen.findAllByTestId(control)) expect(el).toBeEnabled();
  });

  it.each(['general', 'branding', 'notifications', 'security', 'ai', 'event-logs', 'portal', 'billing'])('%s: the sentence stands above the tabs, and no card repeats it', async (tab) => {
    signIn(['organizations:read', 'orgs:read']);
    await open(tab);
    const note = await screen.findByTestId('org-settings-read-only');
    expect(note).toHaveTextContent(SENTENCE);
    expect(note.compareDocumentPosition(screen.getByTestId('org-settings-tab-general')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(screen.getByTestId('org-settings-content')).queryByTestId('settings-read-only')).toBeNull();
  });

  it('a person who may change one card of a tab is told at the card that is locked, not for the whole tab', async () => {
    signIn(['organizations:read', 'ai_agents:write']);
    await open('ai');
    expect(await screen.findByTestId('ai-data-policy')).toBeEnabled();
    expect(screen.queryByTestId('org-settings-read-only')).toBeNull();
    expect(screen.getAllByTestId('settings-read-only').length).toBeGreaterThan(0);
  });

  it.each(TO_READ)('%s is listed only for a person who may read it, and a link to it says "no access"', async (tab, grants) => {
    await open(tab);
    expect(screen.queryByTestId(`org-settings-tab-${tab}`)).toBeNull();
    expect(await screen.findByTestId('org-settings-tab-denied')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId(tab)).toBeNull();
    expect(screen.queryByTestId('org-settings-read-only')).toBeNull();
    cleanup();
    for (const missing of grants.length > 1 ? grants : []) {
      signIn(['organizations:read', ...grants.filter((grant) => grant !== missing)]);
      await open(tab);
      expect(screen.queryByTestId(`org-settings-tab-${tab}`)).toBeNull();
      cleanup();
    }
    signIn(['organizations:read', ...grants]);
    await open(tab);
    expect(screen.getByTestId(`org-settings-tab-${tab}`)).toBeInTheDocument();
    expect(await screen.findByTestId(tab)).toBeInTheDocument();
    expect(screen.queryByTestId('org-settings-tab-denied')).toBeNull();
  });

  it.each([['organization', false], ['partner', true]] as const)('a tab that is closed for a person of the %s: names the administrator: %s', async (scope, named) => {
    session.scope = scope;
    await open('pax8');
    const denied = await screen.findByTestId('org-settings-tab-denied');
    expect(denied).toHaveTextContent('Access denied');
    expect(denied.textContent?.includes('contact your administrator')).toBe(named);
  });

  it('hides no tab while the permissions are not known', async () => {
    signIn(undefined);
    await open('pax8');
    for (const [tab] of TO_READ) expect(screen.getByTestId(`org-settings-tab-${tab}`)).toBeInTheDocument();
    expect(await screen.findByTestId('pax8')).toBeInTheDocument();
  });

  it('general: says so once, above the first card that is locked', async () => {
    await open('general');
    const defaults = await screen.findByTestId('defaults');
    const note = screen.getAllByText(SENTENCE);
    expect(note).toHaveLength(1);
    for (const locked of [screen.getByTestId('org-name-input'), defaults]) {
      // One look for all that is locked here.
      expect(locked.closest('.locked-fields')).not.toBeNull();
      expect(note[0]!.compareDocumentPosition(locked) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('a platform administrator changes an organization in the system scope only', async () => {
    useAuthStore.setState({ user: { id: 'u-1', isPlatformAdmin: true, permissions: [{ resource: 'organizations', action: 'read' }] } as never });
    await open('branding');
    expect(await screen.findByTestId('branding')).toBeDisabled();
    cleanup();
    session.scope = 'system';
    await open('branding');
    expect(await screen.findByTestId('branding')).toBeEnabled();
  });

  it('locks nothing, and says nothing, while the permissions are not known', async () => {
    signIn(undefined);
    await open('branding');
    expect(await screen.findByTestId('branding')).toBeEnabled();
    expect(screen.queryByTestId('settings-read-only')).toBeNull();
    expect(screen.queryByTestId('org-settings-read-only')).toBeNull();
  });

  it('can copy the organization ID without the right to change anything', async () => {
    await open('general');
    await waitFor(() => expect(screen.getByRole('button', { name: /copy organization id/i })).toBeEnabled());
  });
});

describe('OrgSettingsPage for a person whose request is refused', () => {
  const answer = (status: number) => fetchWithAuth.mockImplementation(async () =>
    new Response(JSON.stringify({ error: 'refused' }), { status }));

  it('says that there is no access, without "Try again"', async () => {
    session.scope = 'organization';
    answer(403);
    render(<OrgSettingsPage orgId="org-1" />);
    expect(await screen.findByTestId('org-settings-denied')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
    expect(screen.queryByTestId('org-settings-header')).toBeNull();
    // Nobody of the customer can be given this page.
    expect(screen.getByTestId('org-settings-denied')).toHaveTextContent('This page is for the team of your service provider.');
    expect(screen.getByTestId('org-settings-denied')).not.toHaveTextContent('contact your administrator');
  });

  it('a person of the provider who is refused is not told that the page is for the provider', async () => {
    answer(403);
    render(<OrgSettingsPage orgId="org-1" />);
    expect(await screen.findByTestId('org-settings-denied')).toHaveTextContent("You don't have permission to view this.");
    expect(screen.getByTestId('org-settings-denied')).not.toHaveTextContent('service provider');
    expect(screen.getByTestId('org-settings-denied')).toHaveTextContent('contact your administrator');
  });

  it('any other failure can still be tried again', async () => {
    answer(500);
    render(<OrgSettingsPage orgId="org-1" />);
    expect(await screen.findByRole('button', { name: /try again/i })).toBeInTheDocument();
    expect(screen.queryByTestId('org-settings-denied')).toBeNull();
  });

  it('a refusal for one organization says nothing about the next one', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => (url.includes('/orgs/organizations/org-2')
      ? new Response('{}', { status: 403 })
      : new Response(JSON.stringify(url.includes('effective-settings') ? { effective: {}, locked: [] }
        : url.includes('/orgs/organizations/org-1') ? { id: 'org-1', name: 'Acme', status: 'active', type: 'customer', settings: {} } : { data: [] }), { status: 200 })));
    const { rerender } = render(<OrgSettingsPage orgId="org-2" />);
    expect(await screen.findByTestId('org-settings-denied')).toBeInTheDocument();
    rerender(<OrgSettingsPage orgId="org-1" />);
    expect(await screen.findByTestId('org-settings-header')).toBeInTheDocument();
    expect(screen.queryByTestId('org-settings-denied')).toBeNull();
  });

  it('a refusal that comes late for the organization before leaves the one on screen refused', async () => {
    let refuseFirst = () => {};
    fetchWithAuth.mockImplementation((url: string) => (url.includes('/orgs/organizations/org-1')
      ? new Promise((resolve) => { refuseFirst = () => resolve(new Response('{}', { status: 403 })); })
      : Promise.resolve(new Response('{}', { status: 403 }))));
    const { rerender } = render(<OrgSettingsPage orgId="org-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    rerender(<OrgSettingsPage orgId="org-2" />);
    expect(await screen.findByTestId('org-settings-denied')).toBeInTheDocument();
    await act(async () => refuseFirst());
    expect(screen.getByTestId('org-settings-denied')).toBeInTheDocument();
  });
});
