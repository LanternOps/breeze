import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PartnerSettingsPage from './PartnerSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { PARTNERS_ME_FIXTURE } from './partnerSettings/partnersMeFixture';
import { usePartnerSettingsDraftStore } from './partnerSettings/partnerSettingsDraftStore';
import { SNAPSHOT } from './aiModels/testFixtures';
import { makePolicyView } from './portalAccess/viewFixture';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'u-1', canManagePartnerWide: true } }),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: vi.fn(() => ({ scope: null, orgId: null, partnerId: null })), useJwtClaims: () => ({ status: 'resolved', claims: { scope: null, orgId: null, partnerId: null } }) }));
vi.mock('../auth/MfaPolicyOffBanner', () => ({ PARTNER_SETTINGS_SAVED_EVENT: 'breeze:partner-settings-saved', default: () => null }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const cvEnabled = vi.hoisted(() => ({ value: true }));
vi.mock('../../lib/useCallerVerificationEnabled', () => ({ useCallerVerificationEnabled: () => cvEnabled.value }));
vi.mock('@/lib/api/callerVerification', async () => {
  const { policy, policyValues } = await import('../callerVerification/testFixtures');
  return { getPolicy: vi.fn(async () => ({ maxAchievableTier: 3, row: null, defaults: policyValues, baseline: policyValues, effective: policy })), putPolicy: vi.fn() };
});
const trustApi = vi.hoisted(() => ({ getTrustPageTemplate: vi.fn(), updateTrustPageTemplate: vi.fn() }));
vi.mock('@/lib/api/trustPageTemplate', () => trustApi);
vi.mock('@/components/common/RichTextEditor', () => ({
  default: ({ value, onChange, testId }: { value: string; onChange: (h: string) => void; testId: string }) => (
    <textarea data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 300, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

beforeEach(() => {
  vi.clearAllMocks();
  cvEnabled.value = true;
  usePartnerSettingsDraftStore.getState().reset();
  vi.mocked(useOrgStore).mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  trustApi.getTrustPageTemplate.mockResolvedValue({
    template: null, revision: 0, canManage: true, frameworkOptions: [],
    defaults: { introHtml: null, searchIndexable: false, showPercentages: false, showDeviceCount: false, showManagedBy: true, showHistory: false, hiddenControlIds: [], frameworkView: [] },
  });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/orgs/partners/me') return json(PARTNERS_ME_FIXTURE);
    if (url === '/ai/models') return json(SNAPSHOT);
    if (url === '/partner/ai/data-policy') return json({ policy: null, canManage: true, defaults: { deviceFileReadLevel: 'off', toolOutputRetentionDays: 30 } });
    if (url === '/orgs/partners/me/portal-access-policy') return json({ data: makePolicyView({ kind: 'partner' }) });
    void init;
    return json({ data: [] });
  });
});
afterEach(() => { window.location.hash = ''; vi.restoreAllMocks(); });

async function renderPage(hash = '') {
  window.location.hash = hash;
  render(<PartnerSettingsPage />);
  await screen.findByTestId('partner-settings-panel-heading');
  return userEvent.setup();
}

describe('PartnerSettingsPage with the real email template editor', () => {
  it('asks once before another section drops a changed subject', async () => {
    const browserQuestion = vi.spyOn(window, 'confirm');
    const user = await renderPage('#email-templates');
    await user.click(await screen.findByTestId('email-template-row-ticket_comment_notification'));
    const subject = await screen.findByTestId('email-template-subject');
    await user.type(subject, ' changed');
    const typed = (subject as HTMLInputElement).value;

    await user.click(screen.getByTestId('partner-settings-tab-company'));
    expect(await screen.findAllByTestId('settings-discard-dialog')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('email-template-subject')).toHaveValue(typed);

    await user.click(screen.getByTestId('partner-settings-tab-company'));
    await user.click(await screen.findByTestId('settings-discard-confirm'));
    expect(screen.queryByTestId('email-template-subject')).toBeNull();
    expect(window.location.hash).toBe('#company');
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(browserQuestion).not.toHaveBeenCalled();
  });
});
