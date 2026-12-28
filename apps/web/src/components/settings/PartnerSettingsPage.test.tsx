import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PartnerSettingsPage, { runPartnerSave } from './PartnerSettingsPage';
import { PARTNER_SETTINGS_SAVED_EVENT } from '../auth/MfaPolicyOffBanner';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { getJwtClaims } from '../../lib/authScope';
import { i18n, loadLocale } from '../../lib/i18n';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // The header Save gates on partner-wide access (W2).
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { canManagePartnerWide: true } }),
}));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: vi.fn()
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

const jwtKnown = vi.hoisted(() => ({ value: true }));
vi.mock('../../lib/authScope', () => ({
  getJwtClaims: vi.fn(() => ({ scope: null, orgId: null, partnerId: null })),
  useJwtClaims: () => (jwtKnown.value ? { status: 'resolved', claims: getJwtClaims() } : { status: 'unresolved' }),
}));

vi.mock('../auth/MfaPolicyOffBanner', () => ({ PARTNER_SETTINGS_SAVED_EVENT: 'breeze:partner-settings-saved', default: () => null }));
vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

vi.mock('./EmailTemplatesTab', () => ({
  default: () => <div data-testid="stub-email-templates-tab">EmailTemplatesStub</div>,
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const useOrgStoreMock = vi.mocked(useOrgStore);
const showToastMock = vi.mocked(showToast);
const getJwtClaimsMock = vi.mocked(getJwtClaims);

afterEach(async () => {
  await act(async () => { await i18n.changeLanguage('en'); });
});

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

describe('runPartnerSave', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const PAYLOAD = { name: 'Acme MSP', settings: { timezone: 'UTC' } };

  it('shows a success toast and returns the updated partner on 200', async () => {
    const updated = { id: 'p-1', name: 'Acme MSP', settings: {} };
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(updated));

    const result = await runPartnerSave(PAYLOAD, { onUnauthorized: vi.fn() });

    expect(result).toMatchObject({ id: 'p-1' });
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Partner settings saved' })
    );
  });

  it('shows an error toast and throws ActionError on non-401 failure', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'validation failed' }, false, 422));

    await expect(runPartnerSave(PAYLOAD, { onUnauthorized: vi.fn() })).rejects.toThrow();

    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  // Regression for #1976: a partner-settings save that fails server-side Zod
  // validation must surface the specific field message — not collapse into the
  // generic "Failed to save settings" fallback. The save flows through runAction,
  // which (via extractApiError) recovers issues from the legacy pre-#2201
  // @hono/zod-validator default 400 body (kept for older deployed APIs). Under
  // zod v4 the ZodError's `issues` are non-enumerable, so they are
  // JSON-stringified into `error.message`; this mirrors that legacy wire shape.
  it('surfaces the specific Zod validation message (not the generic fallback) on a 400', async () => {
    const zodValidatorBody = {
      success: false,
      error: {
        name: 'ZodError',
        message: JSON.stringify([
          {
            code: 'custom',
            path: ['settings', 'remoteAccessProviders', 0, 'urlTemplate'],
            message: 'Template must include the {id} placeholder for the per-device value',
          },
        ]),
      },
    };
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(zodValidatorBody, false, 400));

    await expect(runPartnerSave(PAYLOAD, { onUnauthorized: vi.fn() })).rejects.toThrow(
      'Template must include the {id} placeholder for the per-device value'
    );

    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        message: 'Template must include the {id} placeholder for the per-device value',
      })
    );
    expect(showToastMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to save settings' })
    );
  });

  it('calls onUnauthorized and does not show a toast on 401', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 401));
    const onUnauthorized = vi.fn();

    await expect(runPartnerSave(PAYLOAD, { onUnauthorized })).rejects.toThrow();

    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('sends PATCH to /orgs/partners/me with the provided payload', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'p-1', name: 'Acme', settings: {} }));

    await runPartnerSave(PAYLOAD, { onUnauthorized: vi.fn() });

    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      '/orgs/partners/me',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify(PAYLOAD),
      })
    );
  });
});

describe('PartnerSettingsPage language control', () => {
  const renderPartner = async (language = 'en') => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        id: 'partner-1',
        name: 'Acme MSP',
        slug: 'acme',
        type: 'partner',
        plan: 'pro',
        createdAt: '2026-02-09T00:00:00.000Z',
        settings: {
          timezone: 'UTC',
          dateFormat: 'MM/DD/YYYY',
          timeFormat: '12h',
          language,
          contact: {}
        }
      })
    );

    render(<PartnerSettingsPage />);
    await screen.findByRole('heading', { name: /Partner Settings|Configurações do parceiro/i });
    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^regional$/i }));
    return user;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    window.location.hash = '';
    await act(async () => { await i18n.changeLanguage('en'); });
    useOrgStoreMock.mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  });

  it('uses the full content width, not a centred max-width column', async () => {
    await renderPartner();
    const heading = screen.getByRole('heading', { name: /Partner Settings/i });
    const root = heading.closest('header')!.parentElement!;
    expect(root.className).not.toMatch(/\bmax-w-/);
    expect(root.className).not.toMatch(/\bmx-auto\b/);
  });

  it('renders an active selector with "not set" and exactly the supported locales', async () => {
    await renderPartner();

    const languageSelect = screen.getByLabelText('Language') as HTMLSelectElement;
    expect(languageSelect.value).toBe('en');
    expect(Array.from(languageSelect.options).map(option => option.value)).toEqual([
      '', 'en', 'pt-BR', 'es-419', 'fr-FR', 'fr-CA', 'de-DE', 'it-IT', 'tr-TR',
    ]);
    expect(screen.getByText('Default language for partner settings.')).not.toBeNull();
  });

  it('loads pt-BR and includes a language edit in dirty tracking and the save payload', async () => {
    const user = await renderPartner('pt-BR');
    const languageSelect = screen.getByLabelText('Language') as HTMLSelectElement;
    expect(languageSelect.value).toBe('pt-BR');

    const saveButton = screen.getByRole('button', { name: /save settings/i }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    await user.selectOptions(languageSelect, 'en');
    expect(saveButton.disabled).toBe(false);

    await user.click(saveButton);
    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const body = JSON.parse((patchCall![1] as RequestInit).body as string);
    expect(body.settings.language).toBe('en');
  });

  it('regional tab keeps tz/date/time/language controls and the save payload carries no businessHours (#8973)', async () => {
    const user = await renderPartner('en');
    expect(screen.getByTestId('partner-timezone-trigger')).toBeTruthy();
    expect(screen.getByLabelText('Language')).toBeTruthy();
    expect(document.getElementById('partner-date-format')).toBeTruthy();
    expect(document.querySelector('input[name="timeFormat"]')).toBeTruthy();
    expect(document.querySelector('input[name="businessHoursPreset"]')).toBeNull();

    await user.selectOptions(screen.getByLabelText('Language'), 'de-DE');
    await user.click(screen.getByRole('button', { name: /save settings/i }));
    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const body = JSON.parse((patchCall![1] as RequestInit).body as string);
    expect(body.settings).not.toHaveProperty('businessHours');
  });

  it.each(['es-419', 'fr-FR', 'fr-CA', 'de-DE', 'it-IT', 'tr-TR'] as const)(
    'hydrates %s and leaves it out when an unrelated partner setting is saved',
    async (persistedLocale) => {
      const user = await renderPartner(persistedLocale);
      const languageSelect = screen.getByLabelText('Language') as HTMLSelectElement;
      expect(languageSelect.value).toBe(persistedLocale);

      // Timezone is a searchable combobox (issue #2856), not a native select.
      await user.click(screen.getByTestId('partner-timezone-trigger'));
      await user.type(screen.getByTestId('partner-timezone-search'), 'Europe/London');
      await user.click(screen.getByTestId('partner-timezone-option-Europe/London'));
      await user.click(screen.getByRole('button', { name: /save settings/i }));

      const patchCall = fetchWithAuthMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
      );
      expect(patchCall).toBeDefined();
      const body = JSON.parse((patchCall![1] as RequestInit).body as string);
      expect(body.settings).not.toHaveProperty('language');
      // The zone the user picked must reach the PATCH, not just mark the form
      // dirty — a picker that silently drops the selection is issue #2856.
      expect(body.settings.timezone).toBe('Europe/London');
    }
  );

  it('removes the stored language with null when it is put back to "not set"', async () => {
    const user = await renderPartner('de-DE');
    await user.selectOptions(screen.getByLabelText('Language'), '');
    await user.click(screen.getByRole('button', { name: /save settings/i }));
    const patchCall = fetchWithAuthMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
    expect(JSON.parse((patchCall![1] as RequestInit).body as string)).toEqual({ settings: { language: null } });
  });

  it('shows "not set" when the persisted locale is unsupported', async () => {
    await renderPartner('unsupported-locale');

    expect((screen.getByLabelText('Language') as HTMLSelectElement).value).toBe('');
  });

  it('renders the Regional Settings surface in pt-BR', async () => {
    await act(async () => {
      await loadLocale('pt-BR');
      await i18n.changeLanguage('pt-BR');
    });
    await renderPartner('pt-BR');

    // The panel's own h2 (from the shell) now carries the tab label; the card keeps only its description.
    expect(screen.getByTestId('partner-settings-panel-heading').textContent).toBe(i18n.t('partnerSettingsPage.tabs.regional.label', { ns: 'settings' }));
    expect(screen.getByLabelText('Fuso horário')).not.toBeNull();
    expect(screen.getByText('Idioma padrão das configurações do parceiro.')).not.toBeNull();
  });
});

describe('PartnerSettingsPage security clear (#8976)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    window.location.hash = '';
    await act(async () => { await i18n.changeLanguage('en'); });
    useOrgStoreMock.mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  });

  it('sends an explicit null for a cleared session timeout so the server drops the stored value', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        id: 'partner-1', name: 'Acme MSP', slug: 'acme', type: 'partner', plan: 'pro',
        createdAt: '2026-02-09T00:00:00.000Z',
        settings: {
          timezone: 'UTC', dateFormat: 'MM/DD/YYYY', timeFormat: '12h', language: 'en',
          contact: {},
          security: { sessionTimeout: 720, maxSessions: 3 },
        },
      })
    );
    render(<PartnerSettingsPage />);
    await screen.findByRole('heading', { name: /Partner Settings/i });
    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^security$/i }));

    const input = screen.getByDisplayValue('720') as HTMLInputElement;
    await user.clear(input);
    await user.click(screen.getByRole('button', { name: /save settings/i }));

    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const body = JSON.parse((patchCall![1] as RequestInit).body as string);
    expect(body.settings.security.sessionTimeout).toBeNull();
    // Untouched fields are not sent.
    expect(body.settings).toEqual({ security: { sessionTimeout: null } });
  });

  it('offers "not set" for a stored MFA requirement and removes it with null', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        id: 'partner-1', name: 'Acme MSP', slug: 'acme', type: 'partner', plan: 'pro',
        createdAt: '2026-02-09T00:00:00.000Z',
        settings: { contact: {}, security: { requireMfa: false } },
      })
    );
    render(<PartnerSettingsPage />);
    await screen.findByRole('heading', { name: /Partner Settings/i });
    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^security$/i }));
    const select = screen.getByLabelText('Require MFA for all users') as HTMLSelectElement;
    expect(select.value).toBe('no');
    await user.selectOptions(select, 'Not set, each organization decides');
    await user.click(screen.getByRole('button', { name: /save settings/i }));

    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
    );
    expect(JSON.parse((patchCall![1] as RequestInit).body as string)).toEqual({ settings: { security: { requireMfa: null } } });
  });
});

describe('PartnerSettingsPage Company tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useOrgStoreMock.mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  });

  it('renders the Company tab as the default tab with the current company name', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        id: 'partner-1',
        name: 'Acme MSP',
        slug: 'acme',
        type: 'partner',
        plan: 'pro',
        createdAt: '2026-02-09T00:00:00.000Z',
        settings: {
          timezone: 'UTC',
          dateFormat: 'MM/DD/YYYY',
          timeFormat: '12h',
          language: 'en',
          contact: { name: 'Jane' },
          address: { city: 'Denver', country: 'US' },
        },
      })
    );

    render(<PartnerSettingsPage />);

    await screen.findByText('Partner Settings');
    // Company tab is the default, so its content should be visible.
    const nameInput = await screen.findByLabelText(/company name/i) as HTMLInputElement;
    expect(nameInput.value).toBe('Acme MSP');
    const cityInput = screen.getByLabelText(/city/i) as HTMLInputElement;
    expect(cityInput.value).toBe('Denver');
  });

  it('saves company name at the top level and address inside settings', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        id: 'partner-1',
        name: 'Acme MSP',
        slug: 'acme',
        type: 'partner',
        plan: 'pro',
        createdAt: '2026-02-09T00:00:00.000Z',
        settings: {
          timezone: 'UTC',
          dateFormat: 'MM/DD/YYYY',
          timeFormat: '12h',
          language: 'en',
          contact: {},
          address: {},
        },
      })
    );
    // Response to the PATCH — shape doesn't matter for the assertion.
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ id: 'partner-1', name: 'Acme MSP Inc.', settings: {} })
    );

    render(<PartnerSettingsPage />);

    const nameInput = await screen.findByLabelText(/company name/i) as HTMLInputElement;
    const user = userEvent.setup();
    await user.clear(nameInput);
    await user.type(nameInput, 'Acme MSP Inc.');

    const cityInput = screen.getByLabelText(/city/i) as HTMLInputElement;
    await user.type(cityInput, 'Denver');

    const saveBtn = screen.getByRole('button', { name: /save settings/i });
    await user.click(saveBtn);

    // Find the PATCH call (skip any GETs)
    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const body = JSON.parse((patchCall![1] as RequestInit).body as string);
    expect(body.name).toBe('Acme MSP Inc.');
    expect(body.settings.address.city).toBe('Denver');
  });

  // Spec 2026-09-18 D4: MfaPolicyOffBanner (a layout island) re-checks the
  // partner's requireMfa when this event fires, so turning MFA on here clears
  // the banner without a navigation.
  it('dispatches the partner-settings-saved event after a successful save', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        id: 'partner-1',
        name: 'Acme MSP',
        slug: 'acme',
        type: 'partner',
        plan: 'pro',
        createdAt: '2026-02-09T00:00:00.000Z',
        settings: { timezone: 'UTC', contact: {}, address: {} },
      })
    );
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ id: 'partner-1', name: 'Acme MSP Inc.', settings: {} })
    );
    const onSaved = vi.fn();
    window.addEventListener(PARTNER_SETTINGS_SAVED_EVENT, onSaved);
    try {
      render(<PartnerSettingsPage />);
      const nameInput = await screen.findByLabelText(/company name/i) as HTMLInputElement;
      const user = userEvent.setup();
      await user.clear(nameInput);
      await user.type(nameInput, 'Acme MSP Inc.');
      expect(onSaved).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: /save settings/i }));

      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    } finally {
      window.removeEventListener(PARTNER_SETTINGS_SAVED_EVENT, onSaved);
    }
  });

  // #3430 — the Website field reached the API unvalidated. handleSave now blocks
  // the round-trip so the user gets a reason instead of a raw server 400.
  describe('website scheme guard blocks the save', () => {
    const loadedPartner = () =>
      makeJsonResponse({
        id: 'partner-1', name: 'Acme MSP', slug: 'acme', type: 'partner', plan: 'pro',
        createdAt: '2026-02-09T00:00:00.000Z',
        settings: {
          timezone: 'UTC', dateFormat: 'MM/DD/YYYY', timeFormat: '12h', language: 'en',
          contact: {}, address: {},
        },
      });

    const patchCalls = () =>
      fetchWithAuthMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
      );

    it.each(['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'acme.com'])(
      'does not PATCH when the website is %j',
      async (bad) => {
        fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
        fetchWithAuthMock.mockResolvedValueOnce(loadedPartner());

        render(<PartnerSettingsPage />);
        const websiteInput = await screen.findByLabelText(/website/i);
        const user = userEvent.setup();
        await user.type(websiteInput, bad);
        await user.click(screen.getByRole('button', { name: /save settings/i }));

        expect(patchCalls()).toHaveLength(0);
      }
    );

    it('PATCHes a valid https website, trimmed', async () => {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
      fetchWithAuthMock.mockResolvedValueOnce(loadedPartner());
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ id: 'partner-1', name: 'Acme MSP', settings: {} })
      );

      render(<PartnerSettingsPage />);
      const websiteInput = await screen.findByLabelText(/website/i);
      const user = userEvent.setup();
      await user.type(websiteInput, '  https://acme.com  ');
      await user.click(screen.getByRole('button', { name: /save settings/i }));

      const calls = patchCalls();
      expect(calls).toHaveLength(1);
      const body = JSON.parse((calls[0]![1] as RequestInit).body as string);
      expect(body.settings.contact.website).toBe('https://acme.com');
    });
  });

  const partnerWithSignature = (emailSignature: string | null) => ({
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme',
    type: 'partner',
    plan: 'pro',
    emailSignature,
    createdAt: '2026-02-09T00:00:00.000Z',
    settings: {
      timezone: 'UTC',
      dateFormat: 'MM/DD/YYYY',
      timeFormat: '12h',
      language: 'en',
      contact: {},
      address: {},
    },
  });

  it('Company tab saves the support phone and email', async () => {
    const partner = partnerWithSignature(null);
    const contact = { phone: '123', email: 'office@example.test', supportPhone: '456', supportEmail: 'old@example.test' };
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ ...partner, settings: { ...partner.settings, contact } }));
    render(<PartnerSettingsPage />);
    const phone = await screen.findByLabelText(/^support phone$/i);
    const email = screen.getByLabelText(/^support email$/i);
    expect(phone).toHaveValue('456');
    expect(email).toHaveValue('old@example.test');
    const user = userEvent.setup();
    await user.clear(phone);
    await user.type(phone, '789');
    await user.clear(email);
    await user.type(email, 'help@example.test');
    await user.click(screen.getByRole('button', { name: /save settings/i }));
    const patch = fetchWithAuthMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patch?.[1]?.body)).settings.contact)
      .toEqual({ ...contact, supportPhone: '789', supportEmail: 'help@example.test' });
  });

  it('shows the saved email signature and sends an edited value at the payload top level', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse(partnerWithSignature('Best regards,\nAcme MSP'))
    );
    // Response to the PATCH — shape doesn't matter for the assertion.
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ id: 'partner-1', name: 'Acme MSP', settings: {} })
    );

    render(<PartnerSettingsPage />);

    const textarea = await screen.findByTestId('partner-email-signature') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Best regards,\nAcme MSP');

    const saveBtn = screen.getByRole('button', { name: /save settings/i }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    const user = userEvent.setup();
    await user.clear(textarea);
    await user.type(textarea, 'Cheers, The Acme Team');
    expect(saveBtn.disabled).toBe(false);
    await user.click(saveBtn);

    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const body = JSON.parse((patchCall![1] as RequestInit).body as string);
    expect(body.emailSignature).toBe('Cheers, The Acme Team');
  });

  it('sends emailSignature: null when the field is cleared', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse(partnerWithSignature('Old signature'))
    );
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ id: 'partner-1', name: 'Acme MSP', settings: {} })
    );

    render(<PartnerSettingsPage />);

    const textarea = await screen.findByTestId('partner-email-signature') as HTMLTextAreaElement;
    const user = userEvent.setup();
    await user.clear(textarea);
    await user.click(screen.getByRole('button', { name: /save settings/i }));

    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const body = JSON.parse((patchCall![1] as RequestInit).body as string);
    expect(body.emailSignature).toBeNull();
  });
});

describe('PartnerSettingsPage Ticketing tab', () => {
  const partnerResponse = {
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme',
    type: 'partner',
    plan: 'pro',
    createdAt: '2026-02-09T00:00:00.000Z',
    settings: {
      timezone: 'UTC',
      dateFormat: 'MM/DD/YYYY',
      timeFormat: '12h',
      language: 'en',
      contact: {},
      address: {},
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useOrgStoreMock.mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  });

  it('exposes a Ticketing tab in the settings nav', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerResponse));

    render(<PartnerSettingsPage />);

    await screen.findByText('Partner Settings');
    expect(screen.getByTestId('partner-settings-tab-ticketing')).not.toBeNull();
    // Not the active tab by default, so the link-out panel is not mounted yet.
    expect(screen.queryByTestId('partner-settings-ticketing-link')).toBeNull();
  });

  it('the Ticketing rail item is a real link to /settings/ticketing, not an embedded tab group', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerResponse));

    render(<PartnerSettingsPage />);

    await screen.findByText('Partner Settings');
    expect(screen.getByTestId('partner-settings-tab-ticketing')).toHaveAttribute('href', '/settings/ticketing');
    expect(screen.queryByTestId('ticketing-settings-tabs')).not.toBeInTheDocument();
  });

  it('deep-links #ticketing straight to the Ticketing tab panel on mount', async () => {
    window.location.hash = '#ticketing';
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerResponse));

    render(<PartnerSettingsPage />);

    expect(await screen.findByTestId('partner-settings-ticketing-link')).not.toBeNull();
    // No per-tab "enforced" banner on any tab (#9790 W4).
    expect(screen.queryByText(/enforced across all organizations/i)).toBeNull();
  });
});

describe('PartnerSettingsPage Email templates tab', () => {
  const partnerResponse = {
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme',
    type: 'partner',
    plan: 'pro',
    createdAt: '2026-02-09T00:00:00.000Z',
    settings: {
      timezone: 'UTC',
      dateFormat: 'MM/DD/YYYY',
      timeFormat: '12h',
      language: 'en',
      contact: {},
      address: {},
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useOrgStoreMock.mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  });

  it('exposes an Email templates tab immediately after Ticketing', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerResponse));

    render(<PartnerSettingsPage />);

    await screen.findByText('Partner Settings');
    expect(screen.getByRole('link', { name: /^email templates$/i })).not.toBeNull();
    expect(screen.queryByTestId('stub-email-templates-tab')).toBeNull();
    expect(screen.queryByText('Customer ticket emails')).toBeNull();
    expect(screen.getByText(/quotes, invoices, invites/i)).not.toBeNull();
  });

  it('mounts the email templates tab (list kind) with hash #email-templates', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerResponse));

    render(<PartnerSettingsPage />);

    await screen.findByText('Partner Settings');
    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^email templates$/i }));

    expect(screen.getByTestId('stub-email-templates-tab')).not.toBeNull();
    expect(window.location.hash).toBe('#email-templates');
    // W2: one header Save on every tab; nothing is dirty, so it is disabled.
    expect((screen.getByRole('button', { name: /save settings/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('deep-links #email-templates straight to the Email templates tab on mount', async () => {
    window.location.hash = '#email-templates';
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerResponse));

    render(<PartnerSettingsPage />);

    expect(await screen.findByTestId('stub-email-templates-tab')).not.toBeNull();
  });
});

// #8155 W03: the dedicated-tunnel-origin opt-in rides the page Save under
// `settings.networkProxy` (server: orgs.ts partnerSettingsSchema, shallow merge).
describe('PartnerSettingsPage Remote Access — dedicated tunnel origin', () => {
  const partnerWith = (extraSettings: Record<string, unknown>) => ({
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme',
    type: 'partner',
    plan: 'pro',
    createdAt: '2026-02-09T00:00:00.000Z',
    settings: {
      timezone: 'UTC',
      dateFormat: 'MM/DD/YYYY',
      timeFormat: '12h',
      language: 'en',
      contact: {},
      address: {},
      ...extraSettings,
    },
  });

  const openRemoteAccess = async (extraSettings: Record<string, unknown>) => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerWith(extraSettings)));
    window.location.hash = '#remote-access';
    render(<PartnerSettingsPage />);
    return screen.findByTestId('partner-network-proxy-dedicated-origin');
  };

  const patchedSettings = () => {
    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH',
    );
    expect(patchCall).toBeDefined();
    return JSON.parse((patchCall![1] as RequestInit).body as string).settings;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStoreMock.mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
  });

  afterEach(() => {
    window.location.hash = '';
  });

  it('hydrates an opted-in partner, marks the tab dirty on toggle, and saves the explicit choice', async () => {
    const toggle = await openRemoteAccess({ networkProxy: { dedicatedTunnelOrigin: true } });
    expect(toggle).toBeChecked();
    const saveBtn = screen.getByRole('button', { name: /save settings/i }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    const user = userEvent.setup();
    await user.click(toggle);
    expect(saveBtn.disabled).toBe(false);
    await user.click(saveBtn);

    expect(patchedSettings().networkProxy).toEqual({ dedicatedTunnelOrigin: false });
  });

  it('leaves the choice unset for a partner who never chose, so a later default flip still reaches them', async () => {
    const toggle = await openRemoteAccess({});
    expect(toggle).not.toBeChecked();
    const user = userEvent.setup();
    // An unrelated edit on another tab makes the page saveable.
    await user.click(screen.getByRole('link', { name: /^company$/i }));
    await user.type(await screen.findByLabelText(/company name/i), ' Inc.');
    await user.click(screen.getByRole('button', { name: /save settings/i }));

    expect(patchedSettings()).toBeUndefined();
  });
});

describe('PartnerSettingsPage sidebar nav & save contract', () => {
  const partnerResponse = {
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme',
    type: 'partner',
    plan: 'pro',
    createdAt: '2026-02-09T00:00:00.000Z',
    settings: {
      timezone: 'UTC',
      dateFormat: 'MM/DD/YYYY',
      timeFormat: '12h',
      language: 'en',
      contact: {},
      address: {},
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useOrgStoreMock.mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerResponse));
  });

  it('disables Save while clean and enables it (with a nav dirty dot) after an edit', async () => {
    render(<PartnerSettingsPage />);

    const nameInput = await screen.findByLabelText(/company name/i);
    const saveBtn = screen.getByRole('button', { name: /save settings/i }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    const user = userEvent.setup();
    await user.type(nameInput, ' Inc.');

    expect(saveBtn.disabled).toBe(false);
    // The Company nav item flags its unsaved changes for AT via the link name.
    expect(screen.getByRole('link', { name: /^company \(unsaved changes\)$/i })).not.toBeNull();
  });

  it('keeps the header Save on list tabs: an edit on Company stays saveable from Email templates', async () => {
    render(<PartnerSettingsPage />);

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(/company name/i), ' Inc.');
    await user.click(screen.getByRole('link', { name: /^email templates$/i }));

    expect((screen.getByRole('button', { name: /save settings/i }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText('This section saves its own changes.')).toBeNull();
  });

  it('marks the active tab with aria-current and pushes the canonical kebab hash on click', async () => {
    render(<PartnerSettingsPage />);

    await screen.findByText('Partner Settings');
    const user = userEvent.setup();
    const eventLogsLink = screen.getByRole('link', { name: /^event logs$/i });
    await user.click(eventLogsLink);

    expect(window.location.hash).toBe('#event-logs');
    expect(eventLogsLink.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: /^company$/i }).getAttribute('aria-current')).toBeNull();
  });

  it('deep-links the legacy camelCase hash to the right tab', async () => {
    window.location.hash = '#remoteAccess';

    render(<PartnerSettingsPage />);

    const link = await screen.findByRole('link', { name: /^remote access$/i });
    expect(link.getAttribute('aria-current')).toBe('page');
  });

  it('deep-links the canonical kebab-case hash to the right tab', async () => {
    window.location.hash = '#event-logs';

    render(<PartnerSettingsPage />);

    const link = await screen.findByRole('link', { name: /^event logs$/i });
    expect(link.getAttribute('aria-current')).toBe('page');
  });
});

describe('PartnerSettingsPage access gate (no flash-of-access-denied)', () => {
  const partnerResponse = {
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme',
    type: 'partner',
    plan: 'pro',
    createdAt: '2026-02-09T00:00:00.000Z',
    settings: {
      timezone: 'UTC',
      dateFormat: 'MM/DD/YYYY',
      timeFormat: '12h',
      language: 'en',
      contact: {},
      address: {},
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    // Default: token claims do NOT confirm partner scope. Individual tests
    // override this as needed.
    getJwtClaimsMock.mockReturnValue({ scope: null, orgId: null, partnerId: null });
  });

  it('shows the loading state (not access-denied) while the partner context is still resolving', () => {
    // Store is still fetching: currentPartnerId not yet set, isLoading true.
    useOrgStoreMock.mockReturnValue({
      currentPartnerId: null,
      isLoading: true,
      setPartner: vi.fn(),
      adoptPartnerId: vi.fn(),
    } as never);
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<PartnerSettingsPage />);

    // Must NOT show the access-denied state during resolution...
    expect(screen.queryByText('Partner Access Required')).toBeNull();
    expect(
      screen.queryByText('Partner settings are only available to partner-level users.')
    ).toBeNull();
    // ...it shows the loading affordance instead.
    expect(screen.getByText('Loading partner settings...')).not.toBeNull();
  });

  it('waits for the access token before it denies access, and then adopts the partner', async () => {
    const adoptPartnerId = vi.fn();
    useOrgStoreMock.mockReturnValue({
      currentPartnerId: null,
      isLoading: false,
      setPartner: vi.fn(),
      adoptPartnerId,
    } as never);
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', orgId: null, partnerId: 'partner-1' });
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    jwtKnown.value = false;
    try {
      const { rerender } = render(<PartnerSettingsPage />);
      expect(screen.getByText('Loading partner settings...')).not.toBeNull();
      expect(adoptPartnerId).not.toHaveBeenCalled();

      jwtKnown.value = true;
      rerender(<PartnerSettingsPage />);
      await waitFor(() => expect(adoptPartnerId).toHaveBeenCalledWith('partner-1'));
    } finally {
      jwtKnown.value = true;
    }
  });

  it('renders the settings once a partner user resolves', async () => {
    useOrgStoreMock.mockReturnValue({
      currentPartnerId: 'partner-1',
      isLoading: false,
      setPartner: vi.fn(),
      adoptPartnerId: vi.fn(),
    } as never);
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerResponse));

    render(<PartnerSettingsPage />);

    expect(await screen.findByText('Partner Settings')).not.toBeNull();
    expect(screen.queryByText('Partner Access Required')).toBeNull();
  });

  it('seeds a missing partner id from the JWT via adoptPartnerId — never the context-resetting setPartner', async () => {
    // Regression: visiting /settings/partner with currentPartnerId unset used
    // to call setPartner, whose reset + auto-select silently snapped the org
    // scope to the first org (context hijack).
    const setPartner = vi.fn();
    const adoptPartnerId = vi.fn();
    useOrgStoreMock.mockReturnValue({
      currentPartnerId: null,
      isLoading: false,
      setPartner,
      adoptPartnerId,
    } as never);
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', orgId: null, partnerId: 'partner-1' });
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    render(<PartnerSettingsPage />);

    await waitFor(() => expect(adoptPartnerId).toHaveBeenCalledWith('partner-1'));
    expect(setPartner).not.toHaveBeenCalled();
  });

  it('shows access-denied once resolution confirms a genuine non-partner user', async () => {
    // Context finished resolving (isLoading false) with no partner, and the JWT
    // confirms a non-partner scope — the genuine denied case.
    useOrgStoreMock.mockReturnValue({
      currentPartnerId: null,
      isLoading: false,
      setPartner: vi.fn(),
      adoptPartnerId: vi.fn(),
    } as never);
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });

    render(<PartnerSettingsPage />);

    // The mount effect runs setLoading(false) for the confirmed non-partner
    // scope, after which the access-denied state must appear.
    expect(await screen.findByText('Partner Access Required')).not.toBeNull();
    expect(
      screen.getByText('Partner settings are only available to partner-level users.')
    ).not.toBeNull();
    expect(screen.queryByText('Loading partner settings...')).toBeNull();
  });
});

// #4388 W03: the partner ladder is inheritable. Omitting the key means "orgs
// decide", which is a different instruction to the API than any array value.
// The distinction only exists in the serialised PATCH body.
describe('PartnerSettingsPage AI Budgets tab', () => {
  const partnerWithLadder = {
    id: 'partner-1',
    name: 'Acme MSP',
    slug: 'acme',
    type: 'partner',
    plan: 'pro',
    createdAt: '2026-02-09T00:00:00.000Z',
    settings: {
      timezone: 'UTC',
      dateFormat: 'MM/DD/YYYY',
      timeFormat: '12h',
      language: 'en',
      contact: {},
      address: {},
      aiBudgets: { enabled: true, monthlyBudgetCents: 5000, alertThresholdPercents: [50, 80] },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useOrgStoreMock.mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false } as never);
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: [] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(partnerWithLadder));
  });

  const patchedSettings = () => {
    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'
    );
    expect(patchCall).toBeDefined();
    const body = JSON.parse((patchCall![1] as RequestInit).body as string);
    return body.settings as Record<string, Record<string, unknown>>;
  };

  it('drops alertThresholdPercents from the payload when the ladder is cleared', async () => {
    render(<PartnerSettingsPage />);
    await screen.findByText('Partner Settings');

    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^ai budgets & limits$/i }));

    const input = await screen.findByTestId('partner-ai-budget-thresholds-input');
    expect((input as HTMLInputElement).value).toBe('50, 80');
    await user.clear(input);
    await user.tab();

    await user.click(screen.getByRole('button', { name: /save settings/i }));

    const settings = patchedSettings();
    expect(settings.aiBudgets).toBeDefined();
    // Enabled still round-trips, so this is an omitted key, not an omitted tab.
    expect(settings.aiBudgets.enabled).toBe(true);
    expect(settings.aiBudgets).not.toHaveProperty('alertThresholdPercents');
  });

  // Approval mode lives in aiBudgets but is edited on the AI Approvals tab;
  // the page must wire that tab to the shared aiBudgets draft.
  it('approval mode set on the AI Approvals tab reaches aiBudgets in the PATCH, caps kept', async () => {
    render(<PartnerSettingsPage />);
    await screen.findByText('Partner Settings');

    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^ai approvals$/i }));
    await user.selectOptions(await screen.findByTestId('partner-ai-approvals-mode'), 'auto_approve');

    await user.click(screen.getByRole('button', { name: /save settings/i }));

    expect(patchedSettings().aiBudgets).toEqual({
      enabled: true,
      monthlyBudgetCents: 5000,
      alertThresholdPercents: [50, 80],
      approvalMode: 'auto_approve',
    });
  });

  // #9666: "not set" must reach the API as an absent key. The partner PATCH
  // replaces the stored aiBudgets block wholesale, so an omitted `enabled`
  // unlocks every organization's own AI switch; `false` would turn AI off for
  // all of them.
  it('choosing "not set" for AI access drops enabled from the payload and keeps the caps', async () => {
    render(<PartnerSettingsPage />);
    await screen.findByText('Partner Settings');

    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^ai budgets & limits$/i }));

    const select = await screen.findByTestId('partner-ai-budget-enabled');
    await user.selectOptions(select, '');

    await user.click(screen.getByRole('button', { name: /save settings/i }));

    const settings = patchedSettings();
    expect(settings.aiBudgets).not.toHaveProperty('enabled');
    expect(settings.aiBudgets.monthlyBudgetCents).toBe(5000);
  });

  it('Off reaches the payload only after the confirm, with the caps kept', async () => {
    render(<PartnerSettingsPage />);
    await screen.findByText('Partner Settings');

    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^ai budgets & limits$/i }));

    const select = await screen.findByTestId('partner-ai-budget-enabled');
    await user.selectOptions(select, 'off');
    await user.click(await screen.findByTestId('partner-ai-budget-off-confirm'));
    expect(await screen.findByTestId('partner-ai-budget-off-warning')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /save settings/i }));

    expect(patchedSettings().aiBudgets).toMatchObject({ enabled: false, monthlyBudgetCents: 5000 });
  });

  it('cancelling the Off confirm leaves the tab clean and sends nothing', async () => {
    render(<PartnerSettingsPage />);
    await screen.findByText('Partner Settings');

    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^ai budgets & limits$/i }));

    const select = await screen.findByTestId('partner-ai-budget-enabled');
    await user.selectOptions(select, 'off');
    const dialog = await screen.findByTestId('partner-ai-budget-off-confirm-dialog');
    await user.click(within(dialog.closest('[role="dialog"]') as HTMLElement).getByRole('button', { name: /cancel/i }));

    expect((select as HTMLSelectElement).value).toBe('on');
    expect(screen.queryByTestId('partner-ai-budget-off-warning')).toBeNull();
    expect(screen.getByRole('button', { name: /save settings/i })).toBeDisabled();
    expect(fetchWithAuthMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')).toBe(false);
  });

  it('blocks Save while the ladder text does not parse', async () => {
    render(<PartnerSettingsPage />);
    await screen.findByText('Partner Settings');

    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: /^ai budgets & limits$/i }));

    // Commit a real edit first, so the tab is dirty and the Save button is
    // enabled for a reason other than the one under test.
    const input = await screen.findByTestId('partner-ai-budget-thresholds-input');
    await user.clear(input);
    await user.type(input, '60, 90');
    await user.tab();
    const saveBtn = screen.getByRole('button', { name: /save settings/i }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);

    await user.clear(input);
    await user.type(input, '100');
    await user.tab();

    expect(screen.getByTestId('partner-ai-budget-thresholds-error')).not.toBeNull();
    expect(saveBtn.disabled).toBe(true);
  });
});
