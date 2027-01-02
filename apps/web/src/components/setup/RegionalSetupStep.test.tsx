import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authMocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
const i18nMocks = vi.hoisted(() => ({ applyLocale: vi.fn() }));
const appearanceMocks = vi.hoisted(() => ({ writeLocalePreference: vi.fn() }));

const toastMocks = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock('../../stores/auth', () => ({ fetchWithAuth: authMocks.fetchWithAuth }));
vi.mock('../shared/Toast', () => ({ showToast: toastMocks.showToast }));

vi.mock('@/lib/i18n', async () => {
  const actual = await vi.importActual<typeof import('@/lib/i18n')>('@/lib/i18n');
  return { ...actual, applyLocale: i18nMocks.applyLocale };
});

vi.mock('@/lib/appearance', async () => {
  const actual = await vi.importActual<typeof import('@/lib/appearance')>('@/lib/appearance');
  return { ...actual, writeLocalePreference: appearanceMocks.writeLocalePreference };
});

import RegionalSetupStep from './RegionalSetupStep';

const PARTNER = {
  settings: { timezone: 'Europe/Paris', language: 'fr-FR' },
  currencyCode: 'EUR',
  invoiceNumberPrefix: 'FAC',
  invoiceTermsDays: 45,
};

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

/** Every mutating call in the step, keyed by URL, for assertion lookups. */
function patchBody(url: string): Record<string, unknown> | undefined {
  const call = authMocks.fetchWithAuth.mock.calls.find(
    (c) => c[0] === url && c[1]?.method === 'PATCH',
  );
  return call ? JSON.parse(call[1].body as string) : undefined;
}

describe('RegionalSetupStep (#3204)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    i18nMocks.applyLocale.mockResolvedValue({ locale: 'en', usedFallback: false });
    authMocks.fetchWithAuth.mockResolvedValue(jsonRes(PARTNER));
  });

  async function renderLoaded(props: Partial<React.ComponentProps<typeof RegionalSetupStep>> = {}) {
    const onNext = vi.fn();
    render(<RegionalSetupStep orgId={null} siteId="site-1" onNext={onNext} {...props} />);
    await waitFor(() => expect(screen.getByTestId('setup-currency')).toBeInTheDocument());
    return { onNext };
  }

  it('prefills from the partner rather than the UTC/USD/English defaults', async () => {
    await renderLoaded();

    expect(screen.getByTestId('setup-language')).toHaveValue('fr-FR');
    expect(screen.getByTestId('setup-currency')).toHaveValue('EUR');
    // TimezoneSelect renders the committed zone on its trigger button.
    expect(screen.getByTestId('setup-timezone')).toHaveTextContent('Europe/Paris');
  });

  it('saves the zone of the browser under its name of today', async () => {
    const browser = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'Asia/Calcutta' } as Intl.ResolvedDateTimeFormatOptions);
    try {
      authMocks.fetchWithAuth.mockResolvedValue(jsonRes({ ...PARTNER, settings: { timezone: 'UTC', language: 'en' } }));
      const user = userEvent.setup();
      await renderLoaded();
      await user.click(screen.getByRole('button', { name: /save/i }));

      await waitFor(() => expect(patchBody('/orgs/sites/site-1')).toEqual({ timezone: 'Asia/Kolkata' }));
      expect(patchBody('/orgs/partners/me')).toMatchObject({ settings: { timezone: 'Asia/Kolkata' } });
    } finally {
      browser.mockRestore();
    }
  });

  /**
   * The whole point of the step: the site created one step earlier defaults to
   * 'UTC' independently of the partner, so a partner-only write would leave the
   * site — which is what device schedules actually resolve against — on UTC.
   */
  it('writes the timezone to BOTH the partner and the site', async () => {
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(patchBody('/orgs/sites/site-1')).toBeDefined());
    expect(patchBody('/orgs/partners/me')).toEqual({
      settings: { timezone: 'Europe/Paris', language: 'fr-FR' },
    });
    expect(patchBody('/orgs/sites/site-1')).toEqual({ timezone: 'Europe/Paris' });
  });

  /**
   * `partnerBillingSettingsSchema` makes invoiceNumberPrefix and
   * invoiceTermsDays REQUIRED, and the service writes both unconditionally. A
   * currency-only body would 400; hardcoded 'INV'/30 would silently overwrite
   * whatever the partner already had.
   */
  it('echoes the loaded invoice prefix and terms back on the currency PATCH', async () => {
    const user = userEvent.setup();
    await renderLoaded();

    await user.selectOptions(screen.getByTestId('setup-currency'), 'GBP');
    await user.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(patchBody('/partner/billing-settings')).toBeDefined());
    expect(patchBody('/partner/billing-settings')).toEqual({
      currencyCode: 'GBP',
      invoiceNumberPrefix: 'FAC',
      invoiceTermsDays: 45,
    });
  });

  it('applies the chosen language immediately so the rest of setup is translated', async () => {
    const user = userEvent.setup();
    await renderLoaded();

    await user.selectOptions(screen.getByTestId('setup-language'), 'de-DE');

    expect(appearanceMocks.writeLocalePreference).toHaveBeenCalledWith('de-DE');
    expect(i18nMocks.applyLocale).toHaveBeenCalledWith('de-DE');
    expect(toastMocks.showToast).not.toHaveBeenCalled();
  });

  /**
   * When the language chunk fails to load, applyLocale renders English instead
   * — but the select still shows the chosen language and submit still persists
   * it. Without the toast, what the user sees and what gets saved diverge with
   * no signal at all.
   */
  it('warns when the chosen language chunk fails to load and English renders', async () => {
    i18nMocks.applyLocale.mockResolvedValue({ locale: 'de-DE', usedFallback: true });
    const user = userEvent.setup();
    await renderLoaded();

    await user.selectOptions(screen.getByTestId('setup-language'), 'de-DE');

    await waitFor(() =>
      expect(toastMocks.showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error' }),
      ),
    );
  });

  /**
   * The load effect must run exactly once. `useTranslation`'s `t` gets a new
   * identity on every language change, so listing it as a dependency would
   * refetch the partner — and reset the currency the user had already picked —
   * on the very interaction the language select exists to perform.
   */
  it('does not reload (or discard picked values) when the language changes', async () => {
    const user = userEvent.setup();
    await renderLoaded();
    const loadsAfterMount = authMocks.fetchWithAuth.mock.calls.length;

    await user.selectOptions(screen.getByTestId('setup-currency'), 'GBP');
    await user.selectOptions(screen.getByTestId('setup-language'), 'de-DE');

    await new Promise((r) => setTimeout(r, 50));
    expect(authMocks.fetchWithAuth.mock.calls.length).toBe(loadsAfterMount);
    expect(screen.getByTestId('setup-currency')).toHaveValue('GBP');
  });

  /**
   * Advancing after a failed write would silently ship the very defaults this
   * step exists to replace, and the wizard never returns here.
   */
  it('does NOT advance when a write fails, and surfaces the API error', async () => {
    const user = userEvent.setup();
    authMocks.fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH' && url === '/partner/billing-settings') {
        return Promise.resolve(jsonRes({ error: 'Insufficient permissions' }, false, 403));
      }
      return Promise.resolve(jsonRes(PARTNER));
    });
    const { onNext } = await renderLoaded();

    await user.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(screen.getByText(/insufficient permissions/i)).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 50));
    expect(onNext).not.toHaveBeenCalled();
  });

  /**
   * The success banner delays onNext by 600ms, so the callback outlives an
   * unmount. Without the mounted guard + a disabled Back button, a user who
   * clicks Save and then navigates back is silently yanked FORWARD to Install
   * Agent 600ms later by the stale callback.
   */
  it('locks Back while saving and never advances after unmount', async () => {
    // Hold the first PATCH open so the in-flight window is actually observable
    // — with instant mocks `saving` flips back before anything can be asserted.
    let releaseFirstPatch: () => void = () => {};
    const firstPatchHeld = new Promise<void>((resolve) => { releaseFirstPatch = resolve; });
    authMocks.fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') await firstPatchHeld;
      return jsonRes(PARTNER);
    });

    const user = userEvent.setup();
    const onNext = vi.fn();
    const { unmount } = render(
      <RegionalSetupStep orgId={null} siteId="site-1" onNext={onNext} onBack={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByTestId('setup-currency')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /save/i }));

    // Back is unusable for the whole in-flight window.
    await waitFor(() => expect(screen.getByRole('button', { name: /back/i })).toBeDisabled());

    releaseFirstPatch();
    await waitFor(() => expect(screen.getByText(/saved|salv|enregistr/i)).toBeInTheDocument());

    // The user gets away anyway (stepper click, browser back) inside the 600ms
    // banner delay.
    unmount();
    await new Promise((r) => setTimeout(r, 900));

    expect(onNext).not.toHaveBeenCalled();
  });

  it('skips the site PATCH entirely when no site id is available', async () => {
    const user = userEvent.setup();
    const { onNext } = await renderLoaded({ siteId: null });

    await user.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    const siteCalls = authMocks.fetchWithAuth.mock.calls.filter((c) =>
      String(c[0]).startsWith('/orgs/sites/'),
    );
    expect(siteCalls).toEqual([]);
  });

  /**
   * A failed load must not silently present UTC/USD/English as if they were the
   * stored settings — the step would then look like it had nothing to change.
   */
  it('reports a load failure and still offers usable detected values', async () => {
    authMocks.fetchWithAuth.mockResolvedValue(jsonRes({ error: 'boom' }, false, 500));
    await renderLoaded();

    expect(screen.getByText(/couldn't load|could not load/i)).toBeInTheDocument();
    expect(screen.getByTestId('setup-currency')).toHaveValue('USD');
  });
});

/**
 * #14905: the first organization exists before this step, with the currency the
 * company had then. An invoice takes the currency of its organization, never the
 * company's, so without this write the first invoice is in the old one.
 */
describe('RegionalSetupStep: the currency of the first organization', () => {
  const ORG = '/orgs/organizations/org-1';
  const ORG_BILLING = '/orgs/org-1/billing-settings';
  /** What the organization bills in, on the server. */
  let orgCurrency: string;
  /** What the next change of it is answered with, instead of being done. */
  let refusal: (() => Response) | null;

  beforeEach(() => {
    vi.clearAllMocks();
    i18nMocks.applyLocale.mockResolvedValue({ locale: 'en', usedFallback: false });
    orgCurrency = 'USD';
    refusal = null;
    authMocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === ORG) return jsonRes({ id: 'org-1', currencyCode: orgCurrency });
      if (url === ORG_BILLING) {
        const refused = refusal;
        refusal = null;
        if (refused) return refused();
        const sent = JSON.parse(init!.body as string);
        if (sent.expectedCurrentCurrencyCode !== orgCurrency) return jsonRes({ error: 'stale', code: 'ORG_CURRENCY_CHANGED' }, false, 409);
        orgCurrency = sent.currencyCode;
        return jsonRes({ data: {} });
      }
      return jsonRes(PARTNER);
    });
  });

  async function save(onNext = vi.fn()) {
    render(<RegionalSetupStep orgId="org-1" siteId="site-1" onNext={onNext} />);
    await waitFor(() => expect(screen.getByTestId('setup-currency')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    return onNext;
  }
  const changes = () => authMocks.fetchWithAuth.mock.calls.filter(([url]) => url === ORG_BILLING);

  it('changes it to the chosen one, names the one it replaces, and only then goes on', async () => {
    const onNext = await save();
    await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(orgCurrency).toBe('EUR');
    expect(patchBody(ORG_BILLING)).toEqual({
      currencyCode: 'EUR',
      expectedCurrentCurrencyCode: 'USD',
      confirmSnapshotRetention: true,
    });
  });

  it('asks for no organization of the header: the path names the one that is set up', async () => {
    await save();
    await waitFor(() => expect(changes()).toHaveLength(1));
    for (const [url, init] of authMocks.fetchWithAuth.mock.calls) {
      if (url === ORG || url === ORG_BILLING) expect(init?.skipOrgIdInjection).toBe(true);
    }
  });

  it('sends no change when the organization has that currency already', async () => {
    orgCurrency = 'EUR';
    const onNext = await save();
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    expect(changes()).toEqual([]);
  });

  it.each([
    ['is refused', () => jsonRes({ error: 'Permission denied' }, false, 403), /permission denied/i],
    ['gets no answer', () => { throw new TypeError('Failed to fetch'); }, /unexpected error/i],
  ] as [string, () => Response, RegExp][])('when it %s, says what was saved, stays, and Save tries again', async (_name, answer, reason) => {
    refusal = answer;
    const onNext = await save();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/time zone and the currency of your company are saved/i);
    expect(alert).toHaveTextContent(/currency of the organization is not/i);
    expect(alert).toHaveTextContent(reason);
    expect(patchBody('/partner/billing-settings')).toMatchObject({ currencyCode: 'EUR' });
    expect(onNext).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(orgCurrency).toBe('EUR');
  });

  it('reads the currency anew for each Save: a change by somebody else does not block the step', async () => {
    refusal = () => { orgCurrency = 'GBP'; return jsonRes({ error: 'stale', code: 'ORG_CURRENCY_CHANGED' }, false, 409); };
    const onNext = await save();
    expect(await screen.findByRole('alert')).toHaveTextContent(/organization is not/i);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    expect(JSON.parse(changes()[1]![1].body)).toMatchObject({ expectedCurrentCurrencyCode: 'GBP', currencyCode: 'EUR' });
  });

  it('does not guess the old currency when the organization cannot be read', async () => {
    const route = authMocks.fetchWithAuth.getMockImplementation()!;
    authMocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
      url === ORG ? jsonRes({ error: 'Organization not found' }, false, 404) : route(url, init));
    const onNext = await save();
    expect(await screen.findByRole('alert')).toHaveTextContent(/organization not found/i);
    expect(changes()).toEqual([]);
    expect(onNext).not.toHaveBeenCalled();
  });

  it.each([[false, 'EUR'], [true, 'GBP']])(
    'when the company could not be read, USD on the screen is a guess: the organization changes only when the person chose (chosen: %s)',
    async (chosen, expected) => {
      orgCurrency = 'EUR';
      const route = authMocks.fetchWithAuth.getMockImplementation()!;
      authMocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
        url === '/orgs/partners/me' && !init?.method ? jsonRes({}, false, 500) : route(url, init));
      const onNext = vi.fn();
      render(<RegionalSetupStep orgId="org-1" siteId="site-1" onNext={onNext} />);
      const select = await screen.findByTestId('setup-currency');
      if (chosen) fireEvent.change(select, { target: { value: 'GBP' } });
      fireEvent.click(screen.getByRole('button', { name: /save/i }));
      await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
      expect(orgCurrency).toBe(expected);
    },
  );

  it('two presses of Save in a row save once', async () => {
    const onNext = vi.fn();
    render(<RegionalSetupStep orgId="org-1" siteId="site-1" onNext={onNext} />);
    const form = (await screen.findByRole('button', { name: /save/i })).closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await screen.findByText('Regional settings saved');
    fireEvent.submit(form);
    await waitFor(() => expect(onNext).toHaveBeenCalled(), { timeout: 2000 });
    expect(changes()).toHaveLength(1);
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});
