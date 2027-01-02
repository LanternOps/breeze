import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PartnerSettingsPage from './PartnerSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { ALL_TABS } from './partnerSettings/tabRegistry';
import { makePolicyView } from './portalAccess/viewFixture';
import { PARTNERS_ME_FIXTURE } from './partnerSettings/partnersMeFixture';
import { usePartnerSettingsDraftStore } from './partnerSettings/partnerSettingsDraftStore';
import { getPolicy, putPolicy, type PolicyResponse } from '@/lib/api/callerVerification';
import { policy, policyValues } from '../callerVerification/testFixtures';
import { inheritedDraft } from './partnerSettings/units/callerVerificationUnit';

const authState = vi.hoisted(() => ({ user: { id: 'u-1', canManagePartnerWide: true as boolean | undefined } }));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel(authState),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: vi.fn(() => ({ scope: null, orgId: null, partnerId: null })), useJwtClaims: () => ({ status: 'resolved', claims: { scope: null, orgId: null, partnerId: null } }) }));
vi.mock('../auth/MfaPolicyOffBanner', () => ({ PARTNER_SETTINGS_SAVED_EVENT: 'breeze:partner-settings-saved', default: () => null }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('./EmailTemplatesTab', () => ({ default: () => <div data-testid="stub-email-templates-tab" /> }));
const cvEnabled = vi.hoisted(() => ({ value: false }));
vi.mock('../../lib/useCallerVerificationEnabled', () => ({ useCallerVerificationEnabled: () => cvEnabled.value }));
vi.mock('@/lib/api/callerVerification', () => ({ getPolicy: vi.fn(), putPolicy: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

type Handler = (init: RequestInit | undefined) => Response | Promise<Response>;

/** Routes fetchWithAuth by `METHOD path`; anything unrouted answers `{ data: [] }`. */
function routeFetch(routes: Record<string, Handler>) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const handler = routes[`${method} ${url}`];
    if (!handler && url === '/orgs/partners/me/portal-access-policy') return json({ data: makePolicyView({ kind: 'partner' }) });
    return handler ? handler(init) : json({ data: [] });
  });
}

const partnerWith = (settings: Record<string, unknown> = {}) => ({
  ...PARTNERS_ME_FIXTURE,
  settings: { ...PARTNERS_ME_FIXTURE.settings, ...settings },
});

const patchCalls = () => fetchMock.mock.calls.filter(([url, init]) => url === '/orgs/partners/me' && (init as RequestInit | undefined)?.method === 'PATCH');
const saveButton = () => screen.getByTestId('partner-settings-save') as HTMLButtonElement;
const status = () => screen.getByTestId('partner-settings-status');

async function renderPage(hash = '') {
  window.location.hash = hash;
  render(<PartnerSettingsPage />);
  await screen.findByTestId('partner-settings-panel-heading');
  return userEvent.setup();
}

async function openTab(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  await user.click(screen.getByRole('link', { name }));
}

beforeEach(() => {
  vi.clearAllMocks();
  authState.user.canManagePartnerWide = true;
  cvEnabled.value = false;
  usePartnerSettingsDraftStore.getState().reset();
  vi.mocked(useOrgStore).mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  routeFetch({ 'GET /orgs/partners/me': () => json(partnerWith()) });
});

afterEach(() => { window.location.hash = ''; });

describe('PartnerSettingsPage header status and validity (W2 Task 18)', () => {
  it('status line is a polite live region and Save shows on every tab', async () => {
    const user = await renderPage();
    expect(status().getAttribute('role')).toBe('status');
    expect(status().getAttribute('aria-live')).toBe('polite');
    expect(status().textContent).toBe('All changes saved');
    // AI providers and Trust Center need their own fixtures (covered by their unit tests); the rest render on the default mock.
    for (const tab of ALL_TABS.filter(t => t.kind === 'panel' && !['sendingDomains', 'callerVerification', 'aiProvider', 'trustCenter'].includes(t.key))) {
      window.location.hash = `#${tab.hash}`;
      await act(async () => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
      expect(screen.getByTestId('partner-settings-save')).toBeTruthy();
      expect(screen.queryByText('This section saves its own changes.')).toBeNull();
    }
    void user;
  });

  it('status lists every dirty tab before save, and each name opens its tab', async () => {
    const user = await renderPage();
    await user.type(screen.getByLabelText('City'), 'ville');
    await openTab(user, /^security$/i);
    await user.type(screen.getByLabelText('Max Concurrent Sessions'), '4');
    expect(status().textContent).toBe('Unsaved changes in Company, Security.');
    expect(saveButton().disabled).toBe(false);
    await user.click(within(status()).getByRole('button', { name: 'Company' }));
    expect(window.location.hash).toBe('#company');
    expect(screen.getByTestId('partner-settings-panel-heading').textContent).toBe('Company');
  });

  it('an invalid draft on one tab disables Save after switching tabs', async () => {
    const user = await renderPage('#ai-budgets');
    const input = await screen.findByTestId('partner-ai-budget-thresholds-input');
    await user.clear(input);
    await user.type(input, '50,abc');
    await openTab(user, /^company$/i);
    expect(saveButton().disabled).toBe(true);
    expect(status().getAttribute('data-state')).toBe('invalid');
    expect(status().textContent).toBe('Fix 1 field in AI Budgets & Limits to save.');
    await openTab(user, /^ai budgets/i);
    expect((screen.getByTestId('partner-ai-budget-thresholds-input') as HTMLInputElement).value).toBe('50,abc');
    expect(screen.getByTestId('partner-ai-budget-thresholds-error')).toBeTruthy();
  });

  it('invalid website shows inline error with aria-invalid/aria-describedby and blocks Save', async () => {
    const user = await renderPage();
    const website = screen.getByLabelText(/website/i) as HTMLInputElement;
    await user.clear(website);
    await user.type(website, 'ftp://acme.example');
    expect(website.getAttribute('aria-invalid')).toBe('true');
    expect(website.getAttribute('aria-describedby')).toBe('contact-website-error');
    expect(saveButton().disabled).toBe(true);
    expect(status().textContent).toBe('Fix 1 field in Company to save.');
  });

  it('invalid maintenance window blocks Save', async () => {
    const user = await renderPage('#defaults');
    const mw = screen.getByLabelText(/maintenance window/i, { selector: 'input' }) as HTMLInputElement;
    await user.clear(mw);
    await user.type(mw, 'whenever');
    expect(saveButton().disabled).toBe(true);
    expect(status().getAttribute('data-state')).toBe('invalid');
  });

  it('a minimum password length below the server floor is flagged inline and blocks Save (#10081)', async () => {
    const user = await renderPage('#security');
    const input = screen.getByLabelText('Minimum Password Length') as HTMLInputElement;
    await user.clear(input);
    await user.type(input, '2');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe('partner-security-min-length-error');
    expect(screen.getByTestId('partner-security-min-length-error').textContent).toBe('Enter a whole number from 6 to 128.');
    expect(saveButton().disabled).toBe(true);
    expect(status().getAttribute('data-state')).toBe('invalid');
    expect(status().textContent).toBe('Fix 1 field in Security to save.');
    await user.clear(input);
    await user.type(input, '8');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(saveButton().disabled).toBe(false);
  });

  it('a server 400 on a security limit is shown on that field, not as a raw toast blaming other tabs (#10081)', async () => {
    const message = 'Too big: expected number to be <=5';
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'PATCH /orgs/partners/me': () => json({
        error: `settings.security.maxSessions: ${message}`,
        details: { formErrors: [], fieldErrors: { 'settings.security.maxSessions': [message] } },
      }, 400),
    });
    const user = await renderPage();
    await user.type(screen.getByLabelText('City'), 'ville');
    await openTab(user, /^security$/i);
    const input = screen.getByLabelText('Max Concurrent Sessions');
    await user.type(input, '8');
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('invalid'));
    expect(status().textContent).toBe('Fix 1 field in Security to save.');
    expect(screen.getByTestId('partner-security-max-sessions-error').textContent).toBe(message);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const errorToasts = showToastMock.mock.calls.map(([arg]) => arg as { type: string; message: string }).filter(a => a.type === 'error');
    expect(errorToasts.map(a => a.message)).toEqual(['Settings not saved. Fix the highlighted field and save again.']);
    // Changing the value clears the server's verdict on it; the unit is back to
    // "last save failed", so Save is offered again.
    await user.clear(input);
    await user.type(input, '4');
    expect(screen.queryByTestId('partner-security-max-sessions-error')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(status().getAttribute('data-state')).toBe('failed');
    expect(saveButton().disabled).toBe(false);
  });

  it('a successful save drops the server verdict, so re-entering the rejected value is not flagged (#10081)', async () => {
    let reject = true;
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'PATCH /orgs/partners/me': () => (reject
        ? json({ error: 'settings.security.maxSessions: Too big', details: { formErrors: [], fieldErrors: { 'settings.security.maxSessions': ['Too big'] } } }, 400)
        : json(partnerWith())),
    });
    const user = await renderPage('#security');
    const input = screen.getByLabelText('Max Concurrent Sessions');
    await user.type(input, '8');
    await user.click(saveButton());
    await waitFor(() => expect(screen.getByTestId('partner-security-max-sessions-error')).toBeTruthy());
    reject = false;
    await user.clear(input);
    await user.type(input, '4');
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('clean'));
    await user.clear(input);
    await user.type(input, '8');
    expect(screen.queryByTestId('partner-security-max-sessions-error')).toBeNull();
    expect(saveButton().disabled).toBe(false);
  });

  it('a field edited while its rejected save was in flight gets the full toast, not "fix the highlighted field" (#10081)', async () => {
    let release!: (r: Response) => void;
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'PATCH /orgs/partners/me': () => new Promise<Response>(r => { release = r; }),
    });
    const user = await renderPage('#security');
    const input = screen.getByLabelText('Max Concurrent Sessions');
    await user.type(input, '8');
    await user.click(saveButton());
    await user.type(input, '1');
    await act(async () => {
      release(json({ error: 'settings.security.maxSessions: Too big', details: { formErrors: [], fieldErrors: { 'settings.security.maxSessions': ['Too big'] } } }, 400));
    });
    await waitFor(() => expect(showToastMock.mock.calls.some(([a]) => (a as { type: string }).type === 'error')).toBe(true));
    const errorToasts = showToastMock.mock.calls.map(([a]) => a as { type: string; message: string }).filter(a => a.type === 'error');
    expect(errorToasts.map(a => a.message)).toEqual(['Max sessions: Too big']);
    expect(screen.queryByTestId('partner-security-max-sessions-error')).toBeNull();
  });

  it('invalid link focuses the first invalid field', async () => {
    const user = await renderPage();
    const website = screen.getByLabelText(/website/i);
    await user.clear(website);
    await user.type(website, 'ftp://x');
    await openTab(user, /^security$/i);
    await user.click(within(status()).getByRole('button', { name: 'Company' }));
    await waitFor(() => expect(document.activeElement?.id).toBe('contact-website'));
  });

  it('save disabled without partner-wide access', async () => {
    authState.user.canManagePartnerWide = false;
    const user = await renderPage();
    await user.type(screen.getByLabelText('City'), 'ville');
    expect(saveButton().disabled).toBe(true);
    expect(status().textContent).toBe('Saving needs full partner access');
  });

  it('a successful save shows one aggregate toast, re-baselines and keeps the saved event', async () => {
    const saved = vi.fn();
    window.addEventListener('breeze:partner-settings-saved', saved);
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'PATCH /orgs/partners/me': () => json(partnerWith()),
    });
    const user = await renderPage();
    await user.type(screen.getByLabelText('City'), 'ville');
    await user.click(saveButton());
    await waitFor(() => expect(status().textContent).toMatch(/^All changes saved · /));
    expect(patchCalls()).toHaveLength(1);
    expect(saved).toHaveBeenCalledTimes(1);
    const successToasts = showToastMock.mock.calls.filter(([arg]) => (arg as { type: string }).type === 'success');
    expect(successToasts).toEqual([[{ type: 'success', message: 'Partner settings saved' }]]);
    expect(saveButton().disabled).toBe(true);
    window.removeEventListener('breeze:partner-settings-saved', saved);
  });
});

describe('PartnerSettingsPage header Save runs the units (W2 Task 19)', () => {
  it('a failed partners/me save keeps the tabs dirty, says which failed and allows a retry', async () => {
    let fail = true;
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'PATCH /orgs/partners/me': () => (fail ? json({ error: 'boom' }, 500) : json(partnerWith())),
    });
    const user = await renderPage();
    await user.type(screen.getByLabelText('City'), 'ville');
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('failed'));
    expect(status().textContent).toBe("Couldn't save Company.");
    expect(screen.getByRole('link', { name: /^company \(unsaved changes\)$/i })).toBeTruthy();
    expect(saveButton().disabled).toBe(false);
    fail = false;
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('clean'));
    expect(patchCalls()).toHaveLength(2);
  });

  it('an edit made while the save is in flight stays dirty afterwards', async () => {
    let release!: (r: Response) => void;
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'PATCH /orgs/partners/me': () => new Promise<Response>(r => { release = r; }),
    });
    const user = await renderPage();
    const city = screen.getByLabelText('City');
    await user.type(city, 'A');
    await user.click(saveButton());
    expect(status().textContent).toBe('Saving…');
    await user.type(city, 'B');
    await act(async () => { release(json(partnerWith())); });
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('dirty'));
    expect(JSON.parse((patchCalls()[0][1] as RequestInit).body as string).settings.address.city).toBe('SpringfieldA');
  });
});

const cvResponse = (over: Partial<PolicyResponse> = {}): PolicyResponse => ({ maxAchievableTier: 3, row: null, defaults: policyValues, baseline: policyValues, effective: policy, ...over });
const loginPuts = () => fetchMock.mock.calls.filter(([url, init]) => url === '/partners/me/login-branding' && (init as RequestInit | undefined)?.method === 'PUT');

describe('Caller verification and Login page save through the header (W2 Task 20)', () => {
  beforeEach(() => {
    cvEnabled.value = true;
    vi.mocked(getPolicy).mockResolvedValue(cvResponse());
  });

  it('no in-card Save on the partner caller verification tab', async () => {
    await renderPage('#caller-verification');
    await screen.findByTestId('cv-policy-coolingOffHours');
    expect(screen.queryByTestId('cv-policy-save')).toBeNull();
  });

  it('no in-card Save on Login page', async () => {
    await renderPage('#login-branding');
    await screen.findByTestId('login-branding-headline');
    expect(screen.queryByTestId('login-branding-save')).toBeNull();
  });

  it('a Login page draft survives a tab switch and marks its tab dirty', async () => {
    const user = await renderPage('#login-branding');
    await user.type(await screen.findByTestId('login-branding-headline'), 'Hello');
    await openTab(user, /^company$/i);
    expect(status().textContent).toBe('Unsaved changes in Login Branding.');
    await openTab(user, /^login branding/i);
    expect((await screen.findByTestId('login-branding-headline') as HTMLInputElement).value).toBe('Hello');
  });

  it('header Save sends the existing request bodies', async () => {
    vi.mocked(putPolicy).mockResolvedValue(cvResponse({ row: { ...inheritedDraft(), coolingOffHours: 48 } }));
    const user = await renderPage('#caller-verification');
    const cooling = await screen.findByTestId('cv-policy-coolingOffHours');
    await user.clear(cooling);
    await user.type(cooling, '48');
    await user.tab();
    await openTab(user, /^login branding/i);
    await user.type(await screen.findByTestId('login-branding-headline'), 'Hello');
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('clean'));
    expect(putPolicy).toHaveBeenCalledWith({ ownerScope: 'partner' }, { ...inheritedDraft(), coolingOffHours: 48 }, { silentSuccess: true });
    expect((loginPuts()[0][1] as RequestInit).body).toBe('{"logoUrl":null,"accentColor":null,"headline":"Hello"}');
    expect(showToastMock).toHaveBeenCalledTimes(1);
  });

  it('partial success re-baselines only saved units; the retry sends only the failed one', async () => {
    let loginFails = true;
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'PATCH /orgs/partners/me': () => json(partnerWith()),
      'PUT /partners/me/login-branding': () => (loginFails ? json({ error: 'boom' }, 500) : json({ data: {} })),
    });
    const user = await renderPage('#login-branding');
    await user.type(await screen.findByTestId('login-branding-headline'), 'Hello');
    await openTab(user, /^company$/i);
    await user.type(screen.getByLabelText('City'), 'ville');
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('partial'));
    expect(status().textContent).toBe("Couldn't save Login Branding. Other changes saved.");
    expect(screen.getByRole('link', { name: /^company$/i })).toBeTruthy();
    expect(screen.getByRole('link', { name: /^login branding \(unsaved changes\)$/i })).toBeTruthy();
    expect(saveButton().disabled).toBe(false);

    loginFails = false;
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('clean'));
    expect(patchCalls()).toHaveLength(1);
    expect(loginPuts()).toHaveLength(2);
  });

  it('drafts do not outlive the page: unmount and remount start clean', async () => {
    const user = await renderPage('#login-branding');
    await user.type(await screen.findByTestId('login-branding-headline'), 'Hello');
    expect(status().getAttribute('data-state')).toBe('dirty');
    cleanup();
    await renderPage('#login-branding');
    expect((await screen.findByTestId('login-branding-headline') as HTMLInputElement).value).toBe('');
    expect(status().getAttribute('data-state')).toBe('clean');
  });

  it('units run sequentially in rail order', async () => {
    const order: string[] = [];
    let releaseMe!: () => void;
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'PATCH /orgs/partners/me': () => { order.push('partnersMe:start'); return new Promise<Response>(r => { releaseMe = () => { order.push('partnersMe:end'); r(json(partnerWith())); }; }); },
      'PUT /partners/me/login-branding': () => { order.push('loginBranding'); return json({ data: {} }); },
    });
    vi.mocked(putPolicy).mockImplementation(async () => { order.push('callerVerification'); return cvResponse(); });
    const user = await renderPage('#login-branding');
    await user.type(await screen.findByTestId('login-branding-headline'), 'Hello');
    await openTab(user, /^caller verification$/i);
    const cooling = await screen.findByTestId('cv-policy-coolingOffHours');
    await user.clear(cooling);
    await user.type(cooling, '48');
    await user.tab();
    await openTab(user, /^company$/i);
    await user.type(screen.getByLabelText('City'), 'ville');
    await user.click(saveButton());
    await waitFor(() => expect(order).toEqual(['partnersMe:start']));
    await act(async () => { releaseMe(); });
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('clean'));
    expect(order).toEqual(['partnersMe:start', 'partnersMe:end', 'callerVerification', 'loginBranding']);
  });
});

describe('AI data policy saves through the header (W2 Task 22)', () => {
  it('a radio change marks AI Features dirty and the header Save sends the PUT', async () => {
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'GET /partner/ai/data-policy': () => json({ policy: null, canManage: true, defaults: { deviceFileReadLevel: 'no_user_profiles', toolOutputRetentionDays: 30 } }),
      'PUT /partner/ai/data-policy': () => json({ ok: true }),
    });
    const user = await renderPage('#ai-features');
    await user.click(await screen.findByTestId('partner-ai-data-policy-level-off'));
    const puts = () => fetchMock.mock.calls.filter(([url, init]) => url === '/partner/ai/data-policy' && (init as RequestInit | undefined)?.method === 'PUT');
    expect(puts()).toHaveLength(0);
    expect(status().textContent).toBe('Unsaved changes in AI Features.');
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('clean'));
    expect((puts()[0][1] as RequestInit).body).toBe(JSON.stringify({ deviceFileReadLevel: 'off' }));
  });
});

describe('Customer portal sign-in policy saves through the header (portal W3)', () => {
  it('a registration-mode click marks Customer portal dirty and the header Save sends one PATCH with only the changed field', async () => {
    const saved = makePolicyView({ kind: 'partner', capabilities: { selfRegistration: true } });
    routeFetch({
      'GET /orgs/partners/me': () => json(partnerWith()),
      'GET /orgs/partners/me/portal-access-policy': () => json({ data: makePolicyView({ kind: 'partner', capabilities: { selfRegistration: true } }) }),
      'PATCH /orgs/partners/me/portal-access-policy': () => json({ data: saved }),
      'GET /orgs/partners/me/portal-access-requests/summary': () => json({ data: { pendingTotal: 0, orgs: [] } }),
    });
    const user = await renderPage('#customer-portal');
    const patches = () => fetchMock.mock.calls.filter(([url, init]) => url === '/orgs/partners/me/portal-access-policy' && (init as RequestInit | undefined)?.method === 'PATCH');
    await user.click(await screen.findByTestId('portal-access-policy-self-registration-approval'));
    expect(patches()).toHaveLength(0);
    expect(status().textContent).toBe('Unsaved changes in Customer portal.');
    await user.click(saveButton());
    await waitFor(() => expect(status().getAttribute('data-state')).toBe('clean'));
    expect(patches()).toHaveLength(1);
    expect(JSON.parse((patches()[0][1] as RequestInit).body as string)).toEqual({ selfRegistrationMode: 'approval' });
  });
});

describe('review follow-ups', () => {
  it('a failed reload after a partner switch shows the error, never the previous partner', async () => {
    let calls = 0;
    routeFetch({ 'GET /orgs/partners/me': () => (++calls === 1 ? json(partnerWith()) : json({ error: 'down' }, 500)) });
    const view = render(<PartnerSettingsPage />);
    await screen.findByTestId('partner-settings-panel-heading');
    expect((screen.getByLabelText('City') as HTMLInputElement).value).toBe('Springfield');
    vi.mocked(useOrgStore).mockReturnValue({ currentPartnerId: 'partner-2', isLoading: false } as never);
    view.rerender(<PartnerSettingsPage />);
    expect(await screen.findByRole('button', { name: /retry|try again/i })).toBeTruthy();
    expect(screen.queryByLabelText('City')).toBeNull();
    expect(screen.queryByTestId('partner-settings-save')).toBeNull();
  });

  it('Enter in a form that cannot save takes the user to the first invalid field', async () => {
    const user = await renderPage('#ai-budgets');
    const input = await screen.findByTestId('partner-ai-budget-thresholds-input');
    await user.clear(input);
    await user.type(input, '50,abc');
    await openTab(user, /^company$/i);
    await user.type(screen.getByLabelText('City'), '{Enter}');
    await waitFor(() => expect(document.activeElement?.id).toBe('partner-ai-budget-thresholds'));
    expect(patchCalls()).toHaveLength(0);
  });
});
