import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PORTAL_SENSITIVE_FLAG_KEYS } from '@breeze/shared';
import OrgPortalSettingsEditor from './OrgPortalSettingsEditor';
import { fetchWithAuth } from '../../stores/auth';

const account = vi.hoisted(() => ({ user: null as { permissions: { resource: string; action: string }[] } | null }));
vi.mock('../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: account.user }),
  fetchWithAuth: vi.fn()
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_ID = '7c0a1f7e-1111-4222-8333-444455556666';

const SETTINGS = {
  orgId: ORG_ID,
  enableTickets: true,
  enableAssetCheckout: true,
  enableSelfService: false,
  enablePasswordReset: true,
  enableDevices: false,
  enableDashboard: false,
  enableSecurity: false,
  enableBackups: false,
  enableReports: false,
  enableSupportUsage: false,
  enableService: false,
  enableDocuments: false,
  enableLifecycle: false,
  enableHardwareHealth: false,
  enableHardwareInventory: false,
  enablePerformanceMetrics: false,
  enableSoftwareInventory: false,
  enableNetworkVisibility: false,
  enableEdrVisibility: false,
  enableTrustPageEditing: false,
  enableHourBlock: false,
  enablePatchDetail: false,
  enableVulnerabilityDetail: false,
  enablePhysicalPlacement: false,
  supportEmail: 'help@msp.example',
  supportPhone: null,
  welcomeMessage: 'Welcome!',
  footerText: null,
  chromeAccent: null as string | null
};

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

function mockApi(settings: unknown = SETTINGS) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === `/orgs/organizations/${ORG_ID}/portal-settings` && !init?.method) {
      return makeJsonResponse({ data: settings });
    }
    if (url === `/orgs/organizations/${ORG_ID}/portal-settings` && init?.method === 'PATCH') {
      return makeJsonResponse({ data: settings });
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 404);
  });
}

describe('OrgPortalSettingsEditor', () => {
  const onDirty = vi.fn();
  const onSave = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the partner contact source beside the portal overrides', async () => {
    mockApi({ ...SETTINGS, supportEmail: null, partnerName: 'Acme IT', partnerSupportEmail: 'help@example.test' });
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    expect(await screen.findByText(/devices show.*Acme IT/i)).toBeVisible();
    expect(screen.getByTestId('org-portal-support-email')).toHaveAttribute('placeholder', 'help@example.test');
  });

  it('loads and renders the fetched settings', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-portal-settings')).toBeInTheDocument());
    expect((screen.getByTestId('org-portal-toggle-enableTickets') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('org-portal-toggle-enableSelfService') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('org-portal-support-email') as HTMLInputElement).value).toBe('help@msp.example');
    expect((screen.getByTestId('org-portal-support-phone') as HTMLInputElement).value).toBe('');
  });

  // #7510 (settings rules 3 + 4): the org "Footer text" is the org override of
  // the partner document footer. It says it prints on documents, and while it
  // is blank it shows the inherited partner value and where it comes from.
  describe('document footer (#7510)', () => {
    it('says the footer prints on quotes and invoices', async () => {
      mockApi({ ...SETTINGS, partnerInvoiceFooter: 'Thanks for your business' });
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      expect(await screen.findByTestId('org-portal-footer-help')).toHaveTextContent(/quotes and invoices/i);
    });

    it('says where the welcome message appears and that it is plain text (#9675)', async () => {
      mockApi(SETTINGS);
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      const help = await screen.findByTestId('org-portal-welcome-help');
      expect(help).toHaveTextContent(/sign-in page/i);
      expect(help).toHaveTextContent(/plain text/i);
      expect(screen.getByTestId('org-portal-welcome')).toHaveAttribute('aria-describedby', 'portal-welcome-help');
    });

    it('shows the inherited partner footer and its source while the org footer is blank', async () => {
      mockApi({ ...SETTINGS, footerText: null, partnerInvoiceFooter: 'Thanks for your business' });
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      const input = (await screen.findByTestId('org-portal-footer')) as HTMLInputElement;
      expect(input.value).toBe('');
      expect(input.placeholder).toBe('Thanks for your business');
      expect(screen.getByText('Inherits from Partner document footer')).toBeInTheDocument();
    });

    it('says the org footer overrides the partner footer once set', async () => {
      mockApi({ ...SETTINGS, footerText: 'Org line', partnerInvoiceFooter: 'Thanks for your business' });
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      expect(((await screen.findByTestId('org-portal-footer')) as HTMLInputElement).value).toBe('Org line');
      expect(screen.getByText('Overrides Partner document footer (Thanks for your business)')).toBeInTheDocument();
    });

    it('says no partner footer is configured when neither level sets one', async () => {
      mockApi({ ...SETTINGS, footerText: null, partnerInvoiceFooter: null });
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await screen.findByTestId('org-portal-footer');
      expect(screen.getByText('No Partner document footer configured')).toBeInTheDocument();
    });

    // Blank = inherit: a cleared (or whitespace-only) org footer saves as NULL,
    // never '', so it cannot suppress the partner footer on documents.
    it.each(['', '   '])('saves a cleared org footer (%j) as null', async (blank) => {
      mockApi({ ...SETTINGS, footerText: 'Org line', partnerInvoiceFooter: 'Thanks for your business' });
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      fireEvent.change(await screen.findByTestId('org-portal-footer'), { target: { value: blank } });
      fireEvent.click(screen.getByTestId('org-portal-save'));
      await waitFor(() => expect(onSave).toHaveBeenCalled());
      const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
      expect(JSON.parse(String(patchCall![1]!.body)).footerText).toBeNull();
    });

    it('never sends the inherited partner footer back on save', async () => {
      mockApi({ ...SETTINGS, footerText: null, partnerInvoiceFooter: 'Thanks for your business' });
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      fireEvent.change(await screen.findByTestId('org-portal-footer'), { target: { value: '  Org line  ' } });
      fireEvent.click(screen.getByTestId('org-portal-save'));
      await waitFor(() => expect(onSave).toHaveBeenCalled());
      const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
      const body = JSON.parse(String(patchCall![1]!.body));
      expect(body.footerText).toBe('Org line');
      expect(body).not.toHaveProperty('partnerInvoiceFooter');
    });
  });

  it('marks dirty when a toggle changes', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-portal-toggle-enableTickets')).toBeInTheDocument());
    expect(onDirty).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('org-portal-toggle-enableTickets'));
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByTestId('org-portal-toggle-enableTickets'));
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it('saves via PATCH with empty strings normalized to null, then calls onSave', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-portal-save')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('org-portal-toggle-enableTickets'));
    fireEvent.change(screen.getByTestId('org-portal-support-email'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('org-portal-save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(patchCall).toBeDefined();
    const body = JSON.parse(String(patchCall![1]!.body));
    expect(body).toEqual({ enableTickets: false, supportEmail: null });
  });

  it('sends only what was changed, and keeps what is edited while the save runs', async () => {
    mockApi();
    const onSaving = vi.fn();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSaving={onSaving} onSave={onSave} />);
    const phone = (await screen.findByTestId('org-portal-support-phone')) as HTMLInputElement;
    expect(screen.getByTestId('org-portal-save')).toBeDisabled();
    fireEvent.change(phone, { target: { value: '555' } });
    fireEvent.click(screen.getByTestId('org-portal-save'));
    expect(onSaving).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('org-portal-toggle-enableTickets'));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    const bodies = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init!.body)));
    expect(bodies).toEqual([{ supportPhone: '555' }, { enableTickets: false }]);
    expect(screen.getByTestId('org-portal-save')).toBeDisabled();
  });

  it('refetches the Customer view preview after a successful save (stale-preview fix)', async () => {
    mockApi();
    const base = fetchMock.getMockImplementation()!;
    const previewCalls = () =>
      fetchMock.mock.calls.filter(([u]) => String(u).includes('/portal-preview')).length;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/portal-preview')) return makeJsonResponse({ data: { portalUser: null, sections: [], readiness: [] } });
      if (url.includes('/portal-users')) return makeJsonResponse({ data: [] });
      return base(input, init);
    });
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-portal-save')).toBeInTheDocument());
    await waitFor(() => expect(previewCalls()).toBe(1));

    fireEvent.click(screen.getByTestId('org-portal-toggle-enableTickets'));
    fireEvent.click(screen.getByTestId('org-portal-save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    await waitFor(() => expect(previewCalls()).toBe(2));
  });

  it('enables available visibility flags in the local draft', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor
      orgId={ORG_ID}
      onDirty={onDirty}
      onSave={onSave}
    />);

    fireEvent.click(await screen.findByTestId(
      'org-portal-enable-all-visibility',
    ));

    for (const key of [
      'enableDevices',
      'enableDashboard',
      'enableSecurity',
      'enableBackups',
      'enableReports',
      'enableSupportUsage',
      'enableService',
      'enableDocuments',
      'enableLifecycle',
      'enableHardwareHealth',
      'enableHardwareInventory',
      'enablePerformanceMetrics',
      'enableNetworkVisibility',
    ]) {
      expect((screen.getByTestId(
        `org-portal-toggle-${key}`,
      ) as HTMLInputElement).checked).toBe(true);
    }

    expect(onDirty).toHaveBeenCalled();
  });

  it('shows the Support hours toggle from the fetched settings, unchecked by default', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    const toggle = await screen.findByTestId('org-portal-toggle-enableHourBlock');
    expect((toggle as HTMLInputElement).checked).toBe(false);
  });

  it('Enable all visibility does not turn on Support hours (billing-sensitive, enabled one at a time)', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-enable-all-visibility'));

    expect((screen.getByTestId('org-portal-toggle-enableHourBlock') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('org-portal-toggle-enableSupportUsage') as HTMLInputElement).checked).toBe(true);
  });

  it('is disabled while Support usage is off, enabled once it is on', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    const hours = await screen.findByTestId('org-portal-toggle-enableHourBlock') as HTMLInputElement;
    expect(hours.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('org-portal-toggle-enableSupportUsage'));
    expect((screen.getByTestId('org-portal-toggle-enableHourBlock') as HTMLInputElement).disabled).toBe(false);
  });

  it('saves the Support hours flag through the existing runAction PATCH once Support usage is on', async () => {
    mockApi({ ...SETTINGS, enableSupportUsage: true });
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-toggle-enableHourBlock'));
    expect(onDirty).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('org-portal-save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body))).toEqual({ enableHourBlock: true });
  });

  it('turning Support usage off also turns Support hours off', async () => {
    mockApi({ ...SETTINGS, enableSupportUsage: true, enableHourBlock: true });
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-toggle-enableSupportUsage'));

    expect((screen.getByTestId('org-portal-toggle-enableHourBlock') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body))).toMatchObject({ enableSupportUsage: false, enableHourBlock: false });
  });

  it('never saves Support hours ON while Support usage is OFF, even from stale loaded settings', async () => {
    mockApi({ ...SETTINGS, enableSupportUsage: false, enableHourBlock: true });
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body))).toEqual({ enableHourBlock: false });

    // What was saved is what is stored now: switched on again, it is sent.
    await waitFor(() => expect(screen.getByTestId('org-portal-save')).toBeDisabled());
    fireEvent.click(screen.getByTestId('org-portal-toggle-enableSupportUsage'));
    const hours = screen.getByTestId('org-portal-toggle-enableHourBlock') as HTMLInputElement;
    if (!hours.checked) fireEvent.click(hours);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    const last = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').at(-1)!;
    expect(JSON.parse(String(last[1]!.body))).toEqual({ enableSupportUsage: true, enableHourBlock: true });
  });

  it('a change that is taken back leaves nothing to save and nothing unsaved', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    const tickets = await screen.findByTestId('org-portal-toggle-enableTickets');
    fireEvent.click(tickets);
    fireEvent.click(tickets);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    expect(screen.getByTestId('org-portal-save')).toBeDisabled();
  });

  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])(
    'has a translated Support hours label and description in %s',
    async (locale) => {
      const catalog = (await import(`../../locales/${locale}/settings.json`)).default as {
        orgPortalSettingsEditor: { visibility: { toggles: Record<string, { label: string; description: string }> } };
      };
      const entry = catalog.orgPortalSettingsEditor.visibility.toggles.enableHourBlock;
      expect(entry?.label.length).toBeGreaterThan(0);
      expect(entry?.description.length).toBeGreaterThan(0);
    },
  );

  it('preserves individual software opt-in when "Enable all" is clicked', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-enable-all-visibility'));
    const softwareToggle = screen.getByTestId('org-portal-toggle-enableSoftwareInventory') as HTMLInputElement;
    expect(softwareToggle.checked).toBe(false);
    fireEvent.click(softwareToggle);
    expect(softwareToggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId('org-portal-enable-all-visibility'));
    expect(softwareToggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body)).enableSoftwareInventory).toBe(true);
  });

  it('shows the EDR visibility toggle and saves it when toggled individually', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    const toggle = (await screen.findByTestId('org-portal-toggle-enableEdrVisibility')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body)).enableEdrVisibility).toBe(true);
  });

  it('shows the trust-page editing permission with its help text, keeps it out of "Enable all", and saves it (Trust Center W3d)', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    const toggle = (await screen.findByTestId('org-portal-toggle-enableTrustPageEditing')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    const row = toggle.closest('label')!;
    expect(within(row).getByText('Customer trust page editing')).toBeTruthy();
    expect(within(row).getByText(/admin contact/i)).toBeTruthy();
    expect(within(row).getByText(/you still publish/i)).toBeTruthy();

    fireEvent.click(screen.getByTestId('org-portal-enable-all-visibility'));
    expect(toggle.checked).toBe(false);

    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body)).enableTrustPageEditing).toBe(true);
  });

  it('"Enable all" turns EDR visibility on (not a sensitive flag)', async () => {
    expect(PORTAL_SENSITIVE_FLAG_KEYS).not.toContain('enableEdrVisibility');
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    fireEvent.click(await screen.findByTestId('org-portal-enable-all-visibility'));
    expect((screen.getByTestId('org-portal-toggle-enableEdrVisibility') as HTMLInputElement).checked).toBe(true);
  });

  it('keeps patch detail (sensitive) off through "Enable all" and saves it when toggled individually', async () => {
    expect(PORTAL_SENSITIVE_FLAG_KEYS).toContain('enablePatchDetail');
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-enable-all-visibility'));
    const toggle = screen.getByTestId('org-portal-toggle-enablePatchDetail') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('org-portal-enable-all-visibility'));
    expect(toggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body)).enablePatchDetail).toBe(true);
  });

  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])(
    'has a translated patch detail label and description in %s',
    async (locale) => {
      const catalog = (await import(`../../locales/${locale}/settings.json`)).default as {
        orgPortalSettingsEditor: { visibility: { toggles: Record<string, { label: string; description: string }> } };
      };
      const entry = catalog.orgPortalSettingsEditor.visibility.toggles.enablePatchDetail;
      expect(entry?.label.length).toBeGreaterThan(0);
      expect(entry?.description.length).toBeGreaterThan(0);
    },
  );

  it('keeps vulnerability detail (sensitive) off through "Enable all" and saves it when toggled individually', async () => {
    expect(PORTAL_SENSITIVE_FLAG_KEYS).toContain('enableVulnerabilityDetail');
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-enable-all-visibility'));
    const toggle = screen.getByTestId('org-portal-toggle-enableVulnerabilityDetail') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('org-portal-enable-all-visibility'));
    expect(toggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body)).enableVulnerabilityDetail).toBe(true);
  });

  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])(
    'has a translated vulnerability detail label and description in %s',
    async (locale) => {
      const catalog = (await import(`../../locales/${locale}/settings.json`)).default as {
        orgPortalSettingsEditor: { visibility: { toggles: Record<string, { label: string; description: string }> } };
      };
      const entry = catalog.orgPortalSettingsEditor.visibility.toggles.enableVulnerabilityDetail;
      expect(entry?.label.length).toBeGreaterThan(0);
      expect(entry?.description.length).toBeGreaterThan(0);
    },
  );

  it('keeps physical placement (sensitive) off through "Enable all" and saves it when toggled individually', async () => {
    expect(PORTAL_SENSITIVE_FLAG_KEYS).toContain('enablePhysicalPlacement');
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-enable-all-visibility'));
    const toggle = screen.getByTestId('org-portal-toggle-enablePhysicalPlacement') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('org-portal-enable-all-visibility'));
    expect(toggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall![1]!.body)).enablePhysicalPlacement).toBe(true);
  });

  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])(
    'has a translated physical placement label and description in %s',
    async (locale) => {
      const catalog = (await import(`../../locales/${locale}/settings.json`)).default as {
        orgPortalSettingsEditor: { visibility: { toggles: Record<string, { label: string; description: string }> } };
      };
      const entry = catalog.orgPortalSettingsEditor.visibility.toggles.enablePhysicalPlacement;
      expect(entry?.label.length).toBeGreaterThan(0);
      expect(entry?.description.length).toBeGreaterThan(0);
    },
  );

  it('leaves every sensitive flag off when "Enable all" is clicked', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);

    fireEvent.click(await screen.findByTestId('org-portal-enable-all-visibility'));

    expect(PORTAL_SENSITIVE_FLAG_KEYS.length).toBeGreaterThan(0);
    for (const key of PORTAL_SENSITIVE_FLAG_KEYS) {
      expect((screen.getByTestId(`org-portal-toggle-${key}`) as HTMLInputElement).checked).toBe(false);
    }
  });

  it('saves all visibility flags through the existing runAction path', async () => {
    mockApi();
    render(<OrgPortalSettingsEditor
      orgId={ORG_ID}
      onDirty={onDirty}
      onSave={onSave}
    />);

    fireEvent.click(await screen.findByTestId(
      'org-portal-enable-all-visibility',
    ));
    fireEvent.click(screen.getByTestId(
      'org-portal-save',
    ));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(
      ([, init]) => init?.method === 'PATCH',
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall![1]!.body))).toEqual({
      enableDevices: true,
      enableDashboard: true,
      enableSecurity: true,
      enableBackups: true,
      enableReports: true,
      enableSupportUsage: true,
      enableService: true,
      enableDocuments: true,
      enableLifecycle: true,
      enableHardwareHealth: true,
      enableHardwareInventory: true,
      enablePerformanceMetrics: true,
      enableNetworkVisibility: true,
      enableEdrVisibility: true,
    });
  });

  it('shows an error state with retry when the load fails', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'boom' }, false, 500));
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-portal-load-error')).toBeInTheDocument());
  });

  it('does not call onSave when the PATCH fails (runAction toasts the error)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'PATCH') return makeJsonResponse({ error: 'nope' }, false, 500);
      return makeJsonResponse({ data: SETTINGS });
    });
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    fireEvent.click(await screen.findByTestId('org-portal-toggle-enableTickets'));
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(onSave).not.toHaveBeenCalled();
  });

  describe('portal accent', () => {
    it('renders all 8 swatches with the fetched accent checked', async () => {
      mockApi({ ...SETTINGS, chromeAccent: 'navy' });
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await waitFor(() => expect(screen.getByTestId('org-portal-settings')).toBeInTheDocument());

      const group = screen.getByRole('radiogroup', { name: /portal accent/i });
      const swatches = within(group).getAllByRole('radio');
      expect(swatches).toHaveLength(8);

      const navySwatch = screen.getByTestId('org-portal-accent-navy');
      expect(navySwatch).toHaveAttribute('aria-checked', 'true');
      for (const key of ['spruce', 'ink', 'oxblood', 'plum', 'bronze', 'teal', 'forest']) {
        expect(screen.getByTestId(`org-portal-accent-${key}`)).toHaveAttribute('aria-checked', 'false');
      }
    });

    it('defaults the checked swatch to spruce when chromeAccent is null', async () => {
      mockApi();
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await waitFor(() => expect(screen.getByTestId('org-portal-settings')).toBeInTheDocument());
      expect(screen.getByTestId('org-portal-accent-spruce')).toHaveAttribute('aria-checked', 'true');
    });

    it('saves the picked non-default accent key', async () => {
      mockApi();
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await waitFor(() => expect(screen.getByTestId('org-portal-save')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('org-portal-accent-oxblood'));
      expect(onDirty).toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('org-portal-save'));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
      expect(patchCall).toBeDefined();
      const body = JSON.parse(String(patchCall![1]!.body));
      expect(body.chromeAccent).toBe('oxblood');
    });

    it('saves null when spruce is picked', async () => {
      mockApi({ ...SETTINGS, chromeAccent: 'navy' });
      render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await waitFor(() => expect(screen.getByTestId('org-portal-save')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('org-portal-accent-spruce'));
      fireEvent.click(screen.getByTestId('org-portal-save'));

      await waitFor(() => expect(onSave).toHaveBeenCalled());
      const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
      expect(patchCall).toBeDefined();
      const body = JSON.parse(String(patchCall![1]!.body));
      expect(body.chromeAccent).toBeNull();
    });
  });
});

describe('OrgPortalSettingsEditor: switches that need another one, and switches without a page', () => {
  const box = (key: string) => screen.getByTestId(`org-portal-toggle-${key}`) as HTMLInputElement;
  const open = async (over: Record<string, unknown> = {}) => {
    mockApi({ ...SETTINGS, enableNetworkAlerts: false, ...over });
    const onDirty = vi.fn();
    render(<OrgPortalSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={vi.fn()} />);
    await screen.findByTestId('org-portal-settings');
    return onDirty;
  };
  const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init!.body)));
  const save = async () => {
    fireEvent.click(screen.getByTestId('org-portal-save'));
    await waitFor(() => expect(patches().length).toBeGreaterThan(0));
  };
  beforeEach(() => { vi.clearAllMocks(); });

  it.each([
    ['enableLifecycle', 'enableReports', 'Reports'],
    ['enableNetworkAlerts', 'enableNetworkVisibility', 'Network'],
    ['enablePhysicalPlacement', 'enableNetworkVisibility', 'Network'],
    ['enableHourBlock', 'enableSupportUsage', 'Support usage'],
  ])('%s says it needs %s and cannot be turned on without it', async (child, parent, name) => {
    await open();
    expect(box(child)).toBeDisabled();
    expect(box(child)).toHaveAccessibleDescription(expect.stringMatching(new RegExp(`Needs .*${name}.*off`)));
    fireEvent.click(box(parent));
    expect(box(child)).toBeEnabled();
    fireEvent.click(box(child));
    await save();
    expect(patches()[0]).toEqual({ [parent]: true, [child]: true });
  });

  it('turning Network visibility off names what goes off with it, and turning it on again brings that back', async () => {
    const onDirty = await open({ enableNetworkVisibility: true, enableNetworkAlerts: true, enablePhysicalPlacement: true });
    const warning = screen.getByTestId('org-portal-dependents-enableNetworkVisibility');
    expect(warning).toHaveAttribute('aria-live', 'polite');
    expect(warning).toBeEmptyDOMElement();
    fireEvent.click(box('enableNetworkVisibility'));
    expect(warning).toHaveTextContent(/Network alerts.*Physical placement/);
    expect(box('enableNetworkAlerts')).not.toBeChecked();
    expect(box('enablePhysicalPlacement')).not.toBeChecked();
    fireEvent.click(box('enableNetworkVisibility'));
    expect(warning).toBeEmptyDOMElement();
    expect(box('enableNetworkAlerts')).toBeChecked();
    expect(onDirty).toHaveBeenLastCalledWith(false);
    fireEvent.click(box('enableNetworkVisibility'));
    await save();
    expect(patches()[0]).toEqual({ enableNetworkVisibility: false, enableNetworkAlerts: false, enablePhysicalPlacement: false });
  });

  it('"Enable all visibility" also brings back what a needed switch had taken down', async () => {
    await open({ enableNetworkVisibility: true, enableNetworkAlerts: true });
    fireEvent.click(box('enableNetworkVisibility'));
    fireEvent.click(screen.getByTestId('org-portal-enable-all-visibility'));
    expect(box('enableNetworkVisibility')).toBeChecked();
    expect(box('enableNetworkAlerts')).toBeChecked();
    expect(box('enablePhysicalPlacement')).not.toBeChecked();
  });

  it('Support hours that a save switched off is shown as off', async () => {
    await open({ enableHourBlock: true });
    fireEvent.click(box('enableDevices'));
    await save();
    await waitFor(() => expect(box('enableHourBlock')).not.toBeChecked());
  });

  it('a switch stored on without the one it needs is shown as it is, can be turned off, and another save leaves it alone', async () => {
    const onDirty = await open({ enableLifecycle: true });
    expect(onDirty).not.toHaveBeenCalledWith(true);
    expect(box('enableLifecycle')).toBeChecked();
    expect(box('enableLifecycle')).toBeEnabled();
    expect(box('enableLifecycle')).toHaveAccessibleDescription(expect.stringContaining('no effect'));
    fireEvent.click(box('enableDevices'));
    await save();
    expect(patches()[0]).toEqual({ enableDevices: true });
  });

  it.each([
    'enableHardwareHealth', 'enableHardwareInventory', 'enablePerformanceMetrics', 'enableSoftwareInventory',
    'enableNetworkAlerts', 'enablePatchDetail', 'enableVulnerabilityDetail',
  ])('%s says that the portal has no page for it yet', async (key) => {
    await open();
    expect(box(key)).toHaveAccessibleDescription(expect.stringContaining('no page'));
    expect(box(key).closest('label')!.textContent).not.toMatch(/Shows? /);
  });

  it('Asset checkout promises the read-only list only, not checking out and in', async () => {
    await open();
    const text = box('enableAssetCheckout').closest('label')!.textContent!;
    expect(text).toContain('read-only');
    expect(text).not.toContain('can check devices out');
  });

  it('"Enable all visibility" looks locked to a person who may only read, as Save does', async () => {
    account.user = { permissions: [{ resource: 'organizations', action: 'read' }] };
    try {
      await open();
      const button = await screen.findByTestId('org-portal-enable-all-visibility');
      expect(button).toBeDisabled();
      expect(button).toHaveClass('disabled:opacity-50');
    } finally {
      account.user = null;
    }
  });
});
