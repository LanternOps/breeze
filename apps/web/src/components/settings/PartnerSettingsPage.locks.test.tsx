import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Each tab of the partner settings belongs to one route, and the routes ask for
 * different permissions. A person changes the fields of the tabs they may save
 * and reads the others, so an edit that nobody can save never turns Save off.
 */

const authState = vi.hoisted(() => ({ user: { id: 'u-1', canManagePartnerWide: true, permissions: [] as unknown } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel(authState),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: vi.fn(() => ({ scope: null, orgId: null, partnerId: null })), useJwtClaims: () => ({ status: 'resolved', claims: { scope: null, orgId: null, partnerId: null } }) }));
vi.mock('../auth/MfaPolicyOffBanner', () => ({ PARTNER_SETTINGS_SAVED_EVENT: 'breeze:partner-settings-saved', default: () => null }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/useCallerVerificationEnabled', () => ({ useCallerVerificationEnabled: () => true }));
vi.mock('@/lib/api/callerVerification', () => ({ getPolicy: vi.fn(), putPolicy: vi.fn() }));
const trust = vi.hoisted(() => ({ getTrustPageTemplate: vi.fn(), updateTrustPageTemplate: vi.fn() }));
vi.mock('@/lib/api/trustPageTemplate', () => trust);
vi.mock('@/components/common/RichTextEditor', () => ({ default: ({ testId }: { testId: string }) => <textarea data-testid={testId} /> }));

import PartnerSettingsPage from './PartnerSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { getPolicy } from '@/lib/api/callerVerification';
import { policy, policyValues } from '../callerVerification/testFixtures';
import { PARTNERS_ME_FIXTURE } from './partnerSettings/partnersMeFixture';
import { usePartnerSettingsDraftStore } from './partnerSettings/partnerSettingsDraftStore';
import { useInheritanceStore } from './partnerSettings/useTabInheritance';
import { makePolicyView } from './portalAccess/viewFixture';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown) => ({ ok: true, status: 200, statusText: '', json: async () => payload }) as unknown as Response;
const PARTNER = {
  ...PARTNERS_ME_FIXTURE,
  settings: {
    ...PARTNERS_ME_FIXTURE.settings,
    branding: { primaryColor: '#123456', logoUrl: 'https://img.example.com/logo.png', theme: 'custom', customCss: 'a{}' },
    remoteAccessProviders: { providers: [{ id: 'r-1', name: 'Viewer', urlTemplate: 'viewer:{id}', customFieldKey: 'viewer_id', password: 'pw', enabled: true }] },
  },
};
const ANSWERS: Record<string, unknown> = {
  '/orgs/partners/me': PARTNER,
  '/orgs/partners/me/settings-inheritance?tab=security': { data: { tab: 'security', orgCount: 3, fields: [
    { id: 'security.requireMfa', kind: 'locks', partnerSet: true, inForce: true, platformDefault: false, sealed: false, counts: { ownValue: 2, overrides: 0, shadowed: 2 } },
  ] } },
  '/orgs/partners/me/portal-access-policy': { data: makePolicyView({ kind: 'partner' }) },
  '/orgs/partners/me/portal-access-requests/summary': { data: { pendingTotal: 3, orgs: [{ orgId: 'o-1', orgName: 'Alpha', pending: 1 }, { orgId: 'o-2', orgName: 'Beta', pending: 2 }] } },
  '/partner/ai/data-policy': { policy: null, canManage: true, defaults: { deviceFileReadLevel: 'no_user_profiles', toolOutputRetentionDays: 30 } },
};

beforeEach(() => {
  vi.clearAllMocks();
  cleanup();
  authState.user = { id: 'u-1', canManagePartnerWide: true, permissions: [] };
  usePartnerSettingsDraftStore.getState().reset();
  useInheritanceStore.getState().reset();
  vi.mocked(useOrgStore).mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  vi.mocked(getPolicy).mockResolvedValue({ maxAchievableTier: 3, row: null, defaults: policyValues, baseline: policyValues, effective: policy } as never);
  trust.getTrustPageTemplate.mockResolvedValue({
    template: null, revision: 2, canManage: true, frameworkOptions: [],
    defaults: { introHtml: null, searchIndexable: false, showPercentages: false, showDeviceCount: false, showManagedBy: true, showHistory: false, hiddenControlIds: [], frameworkView: ['nist_csf_2'] },
  });
  fetchMock.mockImplementation(async (url: string) => json(ANSWERS[url] ?? { data: [] }));
});

const signIn = (grants: readonly string[], canManagePartnerWide = true) => {
  authState.user = { id: 'u-1', canManagePartnerWide, permissions: ['organizations:read', ...grants].map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) };
};

// What explains a setting, can be copied, shows a typed password or pages a list changes nothing.
const ONLY_SHOWS = '[readonly], [data-testid^="partner-settings-line-"], [data-testid^="partner-settings-badge-"] + span button, button[title="Show password"], [data-testid^="partner-portal-requests"]';
const fields = () => [...document.querySelectorAll<HTMLElement>('form input, form select, form textarea, form button:not([aria-hidden="true"])')]
  .filter((el) => !el.matches(ONLY_SHOWS));
const locked = (el: HTMLElement) => el.matches(':disabled') || el.closest('[inert]') !== null;
const nameOf = (el: HTMLElement) => el.dataset.testid || el.id || el.getAttribute('title') || el.textContent || el.outerHTML.slice(0, 120);
const open = async (hash: string) => {
  cleanup();
  usePartnerSettingsDraftStore.getState().reset();
  window.location.hash = hash;
  render(<PartnerSettingsPage />);
  await screen.findByTestId('partner-settings-panel-heading');
  await waitFor(() => expect(fields().length).toBeGreaterThan(0));
};

const TABS: ReadonlyArray<[hash: string, grant: string]> = [
  ...['company', 'regional', 'security', 'notifications', 'event-logs', 'defaults', 'branding', 'remote-access', 'ai-budgets', 'ai-approvals',
    'caller-verification', 'login-branding', 'trust-center', 'customer-portal'].map((hash): [string, string] => [hash, 'organizations:write']),
  ['ai-features', 'ai_agents:write'],
];

describe('the fields of a partner settings tab go by the right to save that tab', () => {
  it.each(TABS)('%s: changed with %s and the whole partner, read without', async (hash, grant) => {
    const others = ['organizations:write', 'ai_agents:write', 'billing:manage'].filter((g) => g !== grant);
    signIn(['organizations:read', grant]);
    await open(hash);
    const all = fields().length;
    expect(fields().some((el) => !locked(el))).toBe(true);

    for (const [grants, wide] of [[others, true], [[], true], [[grant], false]] as const) {
      signIn(['organizations:read', ...grants], wide);
      await open(hash);
      expect(fields(), 'nothing is hidden').toHaveLength(all);
      expect(fields().filter((el) => !locked(el)).map(nameOf), `${grants.join()} ${wide}`).toEqual([]);
      expect(screen.getByTestId('partner-settings-save')).toBeDisabled();
    }
  });

  it('says on a tab that it can only be read, and says it once', async () => {
    signIn(['organizations:read', 'ai_agents:write']);
    for (const [hash] of TABS) {
      await open(hash);
      const notes = screen.queryAllByText(/^You can view (these settings|this policy) but not change/);
      if (hash === 'ai-features') continue;
      expect(notes.length, hash).toBe(1);
    }
  });

  describe('a role that can change only the approval rule', () => {
    const APPROVAL_ONLY = ['organizations:read', 'users:read', 'users:write'];
    const READ_ONLY = /^You can view these settings but not change/;
    beforeEach(() => {
      fetchMock.mockImplementation(async (url: string) => json(url === '/authenticator/policy' ? {
        policy: { floorOverrides: {}, requireEnrollment: false, enforceFrom: null },
        effective: { source: 'explicit', mode: 'off', requireEnrollment: false, enforceFrom: null, enforcedTiers: [], defaultNotice: null },
        platformDefault: { enforceFrom: null, enforcedTiers: [] },
      } : ANSWERS[url] ?? { data: [] }));
    });

    it('is not told that nothing can be changed where that card stands, and an unsaved rule is named', async () => {
      signIn(APPROVAL_ONLY);
      await open('security');
      const level = await screen.findByTestId('level-low');
      expect(level).toBeEnabled();
      expect(screen.queryAllByText(READ_ONLY)).toEqual([]);
      expect(screen.getByTestId('partner-settings-approval-only')).toHaveTextContent('On this tab you can change only Approval Security.');
      fireEvent.change(level, { target: { value: '2' } });
      await waitFor(() => expect(screen.getByTestId('partner-settings-status')).toHaveAttribute('data-state', 'dirty'));
      expect(screen.getByTestId('partner-settings-status')).toHaveTextContent('Security');
      expect(screen.getByTestId('partner-settings-save')).toBeDisabled();
    });

    it('is still told so on a tab without that card', async () => {
      signIn(APPROVAL_ONLY);
      await open('regional');
      expect(screen.getAllByText(READ_ONLY)).toHaveLength(1);
      expect(screen.queryByTestId('partner-settings-approval-only')).toBeNull();
    });

    it.each([
      ['may not change that rule either', ['organizations:read', 'users:read'], true],
      ['has no rights over the whole partner', APPROVAL_ONLY, false],
    ])('no such exception for a person who %s', async (_who, grants, wide) => {
      signIn(grants, wide);
      await open('security');
      expect(await screen.findByTestId('level-low')).toBeDisabled();
      expect(screen.getByTestId('partner-settings-status')).toHaveAttribute('data-state', 'readOnly');
      expect(screen.queryByTestId('partner-settings-approval-only')).toBeNull();
    });
  });

  it('what explains a setting still works on a tab that is only read', async () => {
    signIn(['organizations:read', 'ai_agents:write']);
    await open('security');
    const count = await screen.findByTestId('partner-settings-line-security.requireMfa-shadowed');
    expect(count).toBeEnabled();
    fireEvent.click(count);
    expect(await screen.findByTestId('partner-settings-drilldown-drawer')).toBeInTheDocument();
    for (const help of document.querySelectorAll('[data-testid^="partner-settings-badge-"] + span button')) expect(help).toBeEnabled();

    await open('remote-access');
    expect(screen.getByTitle('Show password')).toBeEnabled();
    await open('customer-portal');
    expect(await screen.findByTestId('partner-portal-requests-sort')).toBeEnabled();
  });

  it('who may save only one part changes and saves that part; the others cannot turn Save off', async () => {
    const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => `${init!.method} ${url}`);
    signIn(['organizations:read', 'ai_agents:write']);
    await open('company');
    expect(screen.getByLabelText('City')).toBeDisabled();
    fireEvent.click(screen.getByTestId('partner-settings-tab-aiFeatures'));
    fireEvent.click(await screen.findByTestId('partner-ai-data-policy-level-off'));
    expect(screen.getByTestId('partner-settings-save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('partner-settings-save'));
    await waitFor(() => expect(writes()).toEqual(['PUT /partner/ai/data-policy']));

    fetchMock.mockClear();
    signIn(['organizations:write']);
    await open('ai-features');
    expect(screen.getByTestId('partner-ai-data-policy-level-off')).toBeDisabled();
    fireEvent.click(screen.getByTestId('partner-settings-tab-company'));
    fireEvent.change(await screen.findByLabelText('City'), { target: { value: 'Springville' } });
    expect(screen.getByTestId('partner-settings-save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('partner-settings-save'));
    await waitFor(() => expect(writes()).toEqual(['PATCH /orgs/partners/me']));
  });
});

describe('a person who may not read the partner settings', () => {
  it('gets "no access" without "Try again", and nothing is asked', async () => {
    authState.user = { id: 'u-1', canManagePartnerWide: true, permissions: [{ resource: 'billing', action: 'manage' }] };
    render(<PartnerSettingsPage />);
    expect(screen.getByTestId('partner-settings-denied')).toBeInTheDocument();
    expect(screen.queryByText(/retry|try again/i)).toBeNull();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is not told so while the permissions are not known', async () => {
    authState.user = { id: 'u-1', canManagePartnerWide: true, permissions: undefined };
    render(<PartnerSettingsPage />);
    expect(screen.queryByTestId('partner-settings-denied')).toBeNull();
    expect(await screen.findByTestId('partner-settings-header')).toBeInTheDocument();
  });
});
