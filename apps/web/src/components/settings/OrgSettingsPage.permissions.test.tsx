import '@/lib/i18n';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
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
  return { default: Card, OrgApprovalSecurityTab: Card, CallerVerificationPolicyForm: ({ readOnly }: { readOnly?: boolean }) => <button type="button" disabled={readOnly} data-testid={id}>{id}</button> };
});
vi.mock('./OrgDefaultsEditor', card('defaults'));
vi.mock('./OrgBrandingEditor', card('branding'));
vi.mock('./OrgNotificationSettings', card('notifications'));
vi.mock('./OrgAiProcessingToggle', card('ai-processing'));
vi.mock('../callerVerification/CallerVerificationPolicyForm', card('caller-verification'));
vi.mock('./OrgApprovalSecurityTab', card('approval-security'));
vi.mock('./aiModels/OrgModelDefaultsCard', card('model-defaults'));
vi.mock('./OrgAiBudgetSettings', card('ai-budget'));
vi.mock('./OrgAiApprovalTimeoutCard', card('ai-timeout'));
vi.mock('./OrgMlFeaturesCard', card('ml'));
vi.mock('./OrgAiDataPolicyCard', card('ai-data-policy'));
vi.mock('./OrgEventLogSettings', card('event-logs'));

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
  ['approval-security', 'approval-security', 'users:write'],
  ['ai', 'ai-budget', 'organizations:write'],
  ['ai', 'ai-timeout', 'organizations:write'],
  ['ai', 'ml', 'organizations:write'],
  ['ai', 'ai-data-policy', 'ai_agents:write'],
  ['event-logs', 'event-logs', '*:*'],
];

describe('OrgSettingsPage for a person who may read but not change', () => {
  it.each(CASES)('%s: %s can be used only with %s', async (tab, control, grant) => {
    await open(tab);
    for (const el of await screen.findAllByTestId(control)) expect(el).toBeDisabled();
    expect(screen.getAllByText('You can view these settings but not change them.').length).toBeGreaterThan(0);
    cleanup();
    signIn(['organizations:read', grant]);
    await open(tab);
    for (const el of await screen.findAllByTestId(control)) expect(el).toBeEnabled();
  });

  it('general: says so once, above the first card that is locked', async () => {
    await open('general');
    const defaults = await screen.findByTestId('defaults');
    const note = screen.getAllByText('You can view these settings but not change them.');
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
  });

  it('offers the rule for the whole MSP only to somebody with every organization', async () => {
    signIn(['*:*'], false);
    await open('approval-security');
    expect(await screen.findByTestId('approval-security')).toBeDisabled();
  });

  it('can copy the organization ID without the right to change anything', async () => {
    await open('general');
    await waitFor(() => expect(screen.getByRole('button', { name: /copy organization id/i })).toBeEnabled());
  });
});
