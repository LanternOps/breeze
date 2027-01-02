import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '../../lib/i18n';

import PartnerBillingSettingsPage from './PartnerBillingSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { partnerCurrencyCache } from '@/lib/partnerCurrencyCache';
import { asksBeforeLeaving } from '../settings/unsavedFormsFixture';
import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';

// canManagePartnerWide mirrors /users/me (API's canManagePartnerWidePolicies); undefined = not yet known.
let canManagePartnerWide: boolean | undefined = true;
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: { user: { canManagePartnerWide?: boolean } }) => unknown) => sel({ user: { canManagePartnerWide } }),
}));
// Grants for the billing-write gate (invoices:write, same as the PATCH route).
let canWrite = true;
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => canWrite }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function renderPage() {
  return render(<I18nextProvider i18n={i18n}><PartnerBillingSettingsPage /></I18nextProvider>);
}

// OverflowTabs measures button widths via `offsetWidth`, which jsdom always
// reports as 0 — against a `clientWidth` of 0 that collapses to "fits 1 tab"
// (see computeVisible in OverflowTabs.tsx), so every tab past Defaults ends
// up inside the "More" dropdown in tests. Open it before selecting any tab
// other than the first.
async function selectTab(id: string) {
  const testId = id === 'payments' ? 'autopay-payments-tab' : `billing-settings-tab-${id}`;
  const visible = screen.queryByTestId(testId);
  if (visible?.getAttribute('role') === 'tab') {
    await userEvent.click(visible);
    return;
  }
  await userEvent.click(await screen.findByTestId('billing-settings-tab-more'));
  await userEvent.click(await screen.findByTestId(testId));
}

async function gotoDocumentsTab() {
  await selectTab('documents');
}

describe('PartnerBillingSettingsPage', () => {
it('mounts fee settings in the real Payments tab',async()=>{
  fetchMock.mockImplementation(async path=>json(String(path).endsWith('/payment-settings')?feeView():
    {currencyCode:'USD',invoiceNumberPrefix:'INV',invoiceTermsDays:30}));
  renderPage();await selectTab('payments');
  expect(await screen.findByTestId('autopay-fee-settings-page')).toBeInTheDocument();
  expect(await screen.findByTestId('autopay-fees')).toBeInTheDocument();
  expect(screen.getByTestId('autopay-attest-notified')).toBeInTheDocument();
});
it('keeps the Payments tab but hides fees when rollout is off',async()=>{
  fetchMock.mockImplementation(async path=>json(String(path).endsWith('/payment-settings')?feeView(false):
    {currencyCode:'USD',invoiceNumberPrefix:'INV',invoiceTermsDays:30}));
  renderPage();await selectTab('payments');
  await screen.findByTestId('autopay-settings-save');
  expect(screen.queryByTestId('autopay-fees')).toBeNull();
});

it.each([false, true])('mounts Payments when autopayEnabled=%s', async autopayEnabled => {
  const fields = {
    autopayOffsetDays: { value: 0, source: 'default' }, autopayOffsetRule: { value: 'later', source: 'default' },
    autopayCap: { value: { enabled: false }, source: 'default' }, achMode: { value: 'ach_preferred', source: 'default' },
    cardFeeBps: { value: 0, source: 'default' }, achFeeAmount: { value: '0.00', source: 'default' }, feeAttested: false,
    remindersEnabled: { value: false, source: 'default' },
    reminderBeforeDueDays: { value: 3, source: 'default' },
    reminderRepeatDays: { value: null, source: 'default' },
    overdueReminderEveryDays: { value: 7, source: 'default' },
  };
  fetchMock.mockImplementation(async url => {
    if (String(url).endsWith('/billing/payment-settings')) return json({
      effective: fields, inherited: fields, autopayEnabled,
      values: { autopayOffsetDays: null, autopayOffsetRule: null, autopayCapEnabled: null, autopayCapAmount: null, autopayCapCurrency: null, achMode: null },
    });
    return json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 });
  });
  window.location.hash = '#payments';
  renderPage();
  expect(await screen.findByTestId('autopay-payments-shell')).toBeInTheDocument();
  expect(await screen.findByTestId('autopay-reminders-section')).toBeInTheDocument();
  expect(screen.queryByTestId('autopay-settings-section') !== null).toBe(autopayEnabled);
  expect(window.location.hash).toBe('#payments');
  await selectTab('defaults');
  await selectTab('payments');
  expect(await screen.findByTestId('autopay-reminders-section')).toBeInTheDocument();
});

  beforeEach(() => {
    vi.clearAllMocks();
    canWrite = true;
    canManagePartnerWide = true;
    window.location.hash = '';
  });

  it('has six tabs in order: Defaults, Documents, Agreements, Rates, Payments, Connections (Documents onward behind "More" under jsdom)', async () => {
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    expect(await screen.findByTestId('billing-settings-tab-defaults')).toBeInTheDocument();
    await userEvent.click(await screen.findByTestId('billing-settings-tab-more'));
    expect(screen.getByTestId('billing-settings-tab-documents')).toBeInTheDocument();
    expect(screen.getByTestId('billing-settings-tab-connections')).toBeInTheDocument();
    const order = ['billing-settings-tab-defaults', ...['documents', 'agreements', 'rates'].map(id => `billing-settings-tab-${id}`), 'autopay-payments-tab', 'billing-settings-tab-connections'];
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-testid'))).toEqual([order[0]]);
    expect(screen.getAllByRole('menuitem').map(item => item.getAttribute('data-testid'))).toEqual(order.slice(1));
  });

  it('the active tab\'s aria-controls resolves to a tabpanel labelled by that tab', async () => {
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    const tab = await screen.findByTestId('billing-settings-tab-defaults');
    const controls = tab.getAttribute('aria-controls');
    expect(controls).toBeTruthy();
    const panel = document.getElementById(controls!);
    expect(panel).not.toBeNull();
    expect(panel).toHaveAttribute('role', 'tabpanel');
    expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    expect(panel).toContainElement(screen.getByTestId('partner-billing-currency'));
  });

  it('renders AccessDenied (no Retry) when GET /orgs/partners/me is 403', async () => {
    fetchMock.mockResolvedValue(json({ error: 'forbidden' }, false, 403));
    renderPage();
    expect(await screen.findByTestId('partner-billing-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('partner-billing-load-error')).not.toBeInTheDocument();
  });

  it('is read-only without invoices:write: inputs disabled, no Save, notice shown', async () => {
    canWrite = false;
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    const currency = await screen.findByTestId('partner-billing-currency');
    expect(currency).toBeDisabled();
    expect(screen.getByTestId('partner-billing-prefix')).toBeDisabled();
    expect(screen.queryByTestId('partner-billing-save')).not.toBeInTheDocument();
    expect(screen.getByTestId('partner-billing-readonly')).toBeInTheDocument();
    expect(screen.getByTestId('partner-billing-readonly')).not.toHaveTextContent(/all organizations/i);
  });

  it('shows the plain notice (not the partner-wide one) when both the grant and partner-wide access are missing', async () => {
    canWrite = false;
    canManagePartnerWide = false;
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    expect(await screen.findByTestId('partner-billing-readonly')).not.toHaveTextContent(/all organizations/i);
    expect(screen.getByTestId('partner-billing-currency')).toBeDisabled();
  });

  it('is read-only with a partner-wide-specific notice when invoices:write is held but partner-wide access is not (#7517)', async () => {
    canManagePartnerWide = false;
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    expect(await screen.findByTestId('partner-billing-currency')).toBeDisabled();
    expect(screen.queryByTestId('partner-billing-save')).not.toBeInTheDocument();
    expect(screen.getByTestId('partner-billing-readonly')).toHaveTextContent(/all organizations/i);
  });

  it('stays editable when partner-wide capability is not yet known (server still enforces)', async () => {
    canManagePartnerWide = undefined;
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    expect(await screen.findByTestId('partner-billing-currency')).toBeEnabled();
    expect(screen.getByTestId('partner-billing-save')).toBeEnabled();
  });

  it('keeps the form editable with a Save button when invoices:write is held', async () => {
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    expect(await screen.findByTestId('partner-billing-currency')).toBeEnabled();
    expect(screen.getByTestId('partner-billing-save')).toBeEnabled();
    expect(screen.queryByTestId('partner-billing-readonly')).not.toBeInTheDocument();
  });

  it('mounts Rates and its work types manager when selected, with row saves only', async () => {
    fetchMock.mockImplementation(async (url: string) => json(url === '/billing-profiles' ? { profiles: [] } : url.includes('work-types') ? { workTypes: [] } : { currencyCode: 'USD' }));
    renderPage();
    await selectTab('rates');
    expect(await screen.findByTestId('billing-rates-tab')).toBeInTheDocument();
    expect(await screen.findByTestId('work-types-card')).toBeInTheDocument();
    expect(screen.queryByTestId('partner-billing-save')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#rates');
  });

  it('mounts Rates from the hash', async () => {
    window.location.hash = 'rates';
    fetchMock.mockImplementation(async (url: string) => json(url === '/billing-profiles' ? { profiles: [] } : url.includes('work-types') ? { workTypes: [] } : { currencyCode: 'USD' }));
    renderPage();
    expect(await screen.findByTestId('billing-rates-tab')).toBeInTheDocument();
    // Rates is the active tab but collapsed behind "More" under jsdom; the
    // trigger relabels itself to the active overflow tab (see OverflowTabs).
    expect(await screen.findByTestId('billing-settings-tab-more')).toHaveTextContent('Rates');
  });

  it('one Save button serves the page regardless of which tab is active; markup moved to Catalog', async () => {
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    await gotoDocumentsTab();
    expect(screen.getByTestId('partner-billing-save')).toBeInTheDocument();
    expect(screen.queryByTestId('partner-billing-markup')).not.toBeInTheDocument();
    expect(screen.queryByTestId('partner-billing-auto-tax-hardware')).not.toBeInTheDocument();
    expect(screen.queryByTestId('partner-billing-ai-style')).not.toBeInTheDocument();
  });

  it('the Connections tab renders the real BillingConnectionsTab, not a placeholder (M6)', async () => {
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    await selectTab('connections');
    expect(await screen.findByTestId('billing-connections-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('billing-connections-tab-placeholder')).not.toBeInTheDocument();
  });

  it('the Connections tab has no editable fields, so it must not render the Save button either (G2-3)', async () => {
    fetchMock.mockResolvedValue(json({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }));
    renderPage();
    await selectTab('connections');
    expect(await screen.findByTestId('billing-connections-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('partner-billing-save')).not.toBeInTheDocument();
  });

  it('blank company name shows the partner name it falls back to on documents (sweep C3)', async () => {
    fetchMock.mockResolvedValue(json({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      name: 'Default Partner', billingCompanyName: null,
    }));
    renderPage();
    await gotoDocumentsTab();
    await waitFor(() =>
      expect(screen.getByTestId('partner-billing-company-name')).toHaveAttribute('placeholder', 'Default Partner'),
    );
    expect((screen.getByTestId('partner-billing-company-name') as HTMLInputElement).value).toBe('');
  });

  it('loads and shows the seller company name', async () => {
    fetchMock.mockResolvedValue(json({
      currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV',
      invoiceTermsDays: 30, invoiceFooter: null,
      billingCompanyName: 'Acme MSP LLC',
      billingPhone: null, billingWebsite: null,
      billingAddressLine1: null, billingAddressLine2: null,
      billingAddressCity: null, billingAddressRegion: null,
      billingAddressPostalCode: null, billingAddressCountry: null,
      billingTermsAndConditions: null,
    }));
    renderPage();
    await gotoDocumentsTab();
    await waitFor(() =>
      expect((screen.getByTestId('partner-billing-company-name') as HTMLInputElement).value).toBe('Acme MSP LLC'),
    );
  });

  it('loads partner billing and shows the tax rate as a percentage', async () => {
    fetchMock.mockResolvedValue(json({
      currencyCode: 'EUR', defaultTaxRate: '0.085', invoiceNumberPrefix: 'EU',
      invoiceTermsDays: 14, invoiceFooter: 'Thanks',
    }));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('partner-billing-settings')).toBeInTheDocument());
    expect((screen.getByTestId('partner-billing-currency') as HTMLInputElement).value).toBe('EUR');
    // 0.085 fraction -> 8.5 percent
    expect((screen.getByTestId('partner-billing-tax') as HTMLInputElement).value).toBe('8.5');
    expect((screen.getByTestId('partner-billing-prefix') as HTMLInputElement).value).toBe('EU');
  });

  /**
   * #3204 turned the free-text currency field into a <select>. A select whose
   * value is absent from its options silently reads back '' and would then be
   * SAVED as '' — wiping a partner's currency on any unrelated edit. Off-list
   * codes (historical, or set before the curated list existed) must survive.
   */
  it('keeps an off-list stored currency selectable instead of resetting it', async () => {
    fetchMock.mockResolvedValue(json({
      currencyCode: 'ISK', defaultTaxRate: null, invoiceNumberPrefix: 'INV',
      invoiceTermsDays: 30, invoiceFooter: null,
    }));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('partner-billing-settings')).toBeInTheDocument());
    expect((screen.getByTestId('partner-billing-currency') as HTMLSelectElement).value).toBe('ISK');
  });

  it('saves, converting the percentage back to a fraction', async () => {
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (opts?.method === 'PATCH') return json({ data: {} });
      return json({ currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceFooter: null });
    });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('partner-billing-settings')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('partner-billing-tax'), { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('partner-billing-save'));

    await waitFor(() => {
      const patch = fetchMock.mock.calls.find((c) => c[0] === '/partner/billing-settings' && (c[1] as RequestInit)?.method === 'PATCH');
      expect(patch).toBeTruthy();
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toMatchObject({ defaultTaxRate: 0.07, currencyCode: 'USD' });
    });
  });

  it('resets the cached partner currency on a successful save so stale money labels/totals cannot survive', async () => {
    fetchMock.mockImplementation(async (_input: string, opts?: RequestInit) => {
      if (opts?.method === 'PATCH') return json({ data: {} });
      return json({ currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceFooter: null });
    });
    partnerCurrencyCache.value = 'USD';
    const generationBefore = partnerCurrencyCache.generation;

    renderPage();
    await waitFor(() => expect(screen.getByTestId('partner-billing-settings')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('partner-billing-currency'), { target: { value: 'EUR' } });
    fireEvent.click(screen.getByTestId('partner-billing-save'));

    await waitFor(() => expect(partnerCurrencyCache.value).toBeNull());
    expect(partnerCurrencyCache.generation).toBeGreaterThan(generationBefore);
  });

  it('#3205 W07: the appendix checkbox round-trips (Documents tab)', async () => {
    fetchMock.mockImplementation(async (_input: string, opts?: RequestInit) => {
      if (opts?.method === 'PATCH') return json({ data: {} });
      return json({
        currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
        invoiceDeviceAppendix: true, invoiceFooter: null,
      });
    });
    renderPage();
    await gotoDocumentsTab();
    const box = await screen.findByTestId('partner-billing-device-appendix') as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    fireEvent.click(screen.getByTestId('partner-billing-save'));
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find((c) => c[0] === '/partner/billing-settings' && (c[1] as RequestInit)?.method === 'PATCH');
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toMatchObject({ invoiceDeviceAppendix: false });
    });
  });

  it('#8604: time entry line settings load from the partner payload and ride the save body', async () => {
    fetchMock.mockImplementation(async (_input: string, opts?: RequestInit) => {
      if (opts?.method === 'PATCH') return json({ data: {} });
      return json({
        currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceFooter: null,
        invoiceLineGrouping: 'day', invoiceLineShowDate: true, invoiceLineShowNote: false, invoiceLineShowWorkedTime: true,
      });
    });
    renderPage();
    await gotoDocumentsTab();
    expect(((await screen.findByTestId('partner-billing-line-show-date')) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('partner-billing-line-show-note') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('partner-billing-line-grouping') as HTMLSelectElement).value).toBe('day');
    fireEvent.click(screen.getByTestId('partner-billing-line-show-worked-time'));
    fireEvent.click(screen.getByTestId('partner-billing-save'));
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find((c) => c[0] === '/partner/billing-settings' && (c[1] as RequestInit)?.method === 'PATCH');
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({
        currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceLineShowWorkedTime: false,
      });
    });
  });

  it('#8604: an older payload without the fields reads as the defaults', async () => {
    fetchMock.mockImplementation(async () => json({
      currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceFooter: null,
    }));
    renderPage();
    await gotoDocumentsTab();
    expect(((await screen.findByTestId('partner-billing-line-show-date')) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('partner-billing-line-show-note') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('partner-billing-line-show-worked-time') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('partner-billing-line-grouping') as HTMLSelectElement).value).toBe('entry');
  });

  it('#6635: the on-behalf acceptance notice toggle loads off by default and round-trips', async () => {
    fetchMock.mockImplementation(async (_input: string, opts?: RequestInit) => {
      if (opts?.method === 'PATCH') return json({ data: {} });
      // Field absent from the payload (older API) must read as OFF, not ON.
      return json({
        currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceFooter: null,
      });
    });
    renderPage();
    await gotoDocumentsTab();
    const box = await screen.findByTestId('partner-billing-notify-on-behalf-acceptance') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    fireEvent.click(screen.getByTestId('partner-billing-save'));
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find((c) => c[0] === '/partner/billing-settings' && (c[1] as RequestInit)?.method === 'PATCH');
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toMatchObject({ notifyCustomerOnBehalfAcceptance: true });
    });
  });

  it('#3205 W07: leaves an enabled appendix default alone on an unrelated settings save', async () => {
    fetchMock.mockImplementation(async (_input: string, opts?: RequestInit) => {
      if (opts?.method === 'PATCH') return json({ data: {} });
      return json({
        currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
        invoiceDeviceAppendix: true, invoiceFooter: null,
      });
    });
    renderPage();
    await gotoDocumentsTab();
    const box = await screen.findByTestId('partner-billing-device-appendix') as HTMLInputElement;
    expect(box.checked).toBe(true);

    await userEvent.click(screen.getByTestId('billing-settings-tab-defaults'));
    fireEvent.change(screen.getByTestId('partner-billing-prefix'), { target: { value: 'ACME' } });
    fireEvent.click(screen.getByTestId('partner-billing-save'));

    await waitFor(() => {
      const patch = fetchMock.mock.calls.find((c) => c[0] === '/partner/billing-settings' && (c[1] as RequestInit)?.method === 'PATCH');
      expect(patch).toBeTruthy();
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({
        currencyCode: 'USD', invoiceTermsDays: 30, invoiceNumberPrefix: 'ACME',
      });
    });
  });

  it('uppercases billingAddressCountry and normalizes whitespace-only address fields to null on save', async () => {
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (opts?.method === 'PATCH') return json({ data: {} });
      return json({
        currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
        invoiceFooter: null, billingCompanyName: null, billingPhone: null, billingWebsite: null,
        billingAddressLine1: '1 Main St', billingAddressLine2: null,
        billingAddressCity: null, billingAddressRegion: null, billingAddressPostalCode: null,
        billingAddressCountry: null, billingTermsAndConditions: null,
      });
    });
    renderPage();
    await gotoDocumentsTab();
    await waitFor(() => expect(screen.getByTestId('partner-billing-addr1')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('partner-billing-addr1'), { target: { value: '   ' } });
    fireEvent.change(screen.getByTestId('partner-billing-country'), { target: { value: 'us' } });
    fireEvent.click(screen.getByTestId('partner-billing-save'));

    await waitFor(() => {
      const patch = fetchMock.mock.calls.find((c) => c[0] === '/partner/billing-settings' && (c[1] as RequestInit)?.method === 'PATCH');
      expect(patch).toBeTruthy();
      const body = JSON.parse((patch![1] as RequestInit).body as string);
      expect(body).toMatchObject({ billingAddressCountry: 'US' });
      expect(body.billingAddressLine1).toBeNull();
    });
  });

  it('loads and shows the current document theme and page size, and PATCHes changes', async () => {
    fetchMock.mockImplementation(async (input: string, opts?: RequestInit) => {
      if (opts?.method === 'PATCH') return json({ data: {} });
      return json({
        currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
        invoiceFooter: null, documentTheme: 'condensed', documentPageSize: 'letter',
      });
    });
    renderPage();
    await gotoDocumentsTab();
    await waitFor(() => expect(screen.getByTestId('partner-billing-document-theme')).toBeInTheDocument());

    expect((screen.getByTestId('partner-billing-document-theme') as HTMLSelectElement).value).toBe('condensed');
    expect((screen.getByTestId('partner-billing-document-page-size') as HTMLSelectElement).value).toBe('letter');

    fireEvent.change(screen.getByTestId('partner-billing-document-theme'), { target: { value: 'classic' } });
    fireEvent.change(screen.getByTestId('partner-billing-document-page-size'), { target: { value: 'a4' } });
    fireEvent.click(screen.getByTestId('partner-billing-save'));

    await waitFor(() => {
      const patch = fetchMock.mock.calls.find((c) => c[0] === '/partner/billing-settings' && (c[1] as RequestInit)?.method === 'PATCH');
      expect(patch).toBeTruthy();
      expect(JSON.parse((patch![1] as RequestInit).body as string)).toMatchObject({
        documentTheme: 'classic', documentPageSize: 'a4',
      });
    });
  });

  // #12097: a partner that never chose a page size follows its region default;
  // the form shows that default, where it comes from, and saving keeps it unset.
  describe('page size region default (#12097)', () => {
    const loaded = (over: Record<string, unknown>) => json({
      currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      invoiceFooter: null, documentTheme: 'classic', documentPageSize: 'a4',
      documentPageSizeChoice: null, documentPageSizeFallback: 'letter',
      billingAddressCountry: 'DE', ...over,
    });
    const patchBody = () => {
      const patch = fetchMock.mock.calls.find((c) => c[0] === '/partner/billing-settings' && (c[1] as RequestInit)?.method === 'PATCH');
      return patch ? JSON.parse((patch[1] as RequestInit).body as string) : null;
    };

    it('shows "Region default" with the resolved size and its source', async () => {
      fetchMock.mockImplementation(async (_input: string, opts?: RequestInit) => (opts?.method === 'PATCH' ? json({ data: {} }) : loaded({})));
      renderPage();
      await gotoDocumentsTab();
      await waitFor(() => expect(screen.getByTestId('partner-billing-document-page-size')).toBeInTheDocument());

      const select = screen.getByTestId('partner-billing-document-page-size') as HTMLSelectElement;
      expect(select.value).toBe('');
      expect(select.options[select.selectedIndex]!.textContent).toBe('Region default (A4)');
      expect(screen.getByTestId('partner-billing-document-page-size-source').textContent).toMatch(/billing address/i);
    });

    it('follows the billing country live as it is edited', async () => {
      fetchMock.mockImplementation(async () => loaded({}));
      renderPage();
      await gotoDocumentsTab();
      await waitFor(() => expect(screen.getByTestId('partner-billing-document-page-size')).toBeInTheDocument());

      fireEvent.change(screen.getByTestId('partner-billing-country'), { target: { value: 'CA' } });
      const select = screen.getByTestId('partner-billing-document-page-size') as HTMLSelectElement;
      expect(select.options[select.selectedIndex]!.textContent).toBe('Region default (Letter)');
    });

    it('with no country anywhere, shows the server default and says so', async () => {
      fetchMock.mockImplementation(async () => loaded({ billingAddressCountry: null, documentPageSizeFallback: 'a4' }));
      renderPage();
      await gotoDocumentsTab();
      await waitFor(() => expect(screen.getByTestId('partner-billing-document-page-size')).toBeInTheDocument());
      const select = screen.getByTestId('partner-billing-document-page-size') as HTMLSelectElement;
      expect(select.options[select.selectedIndex]!.textContent).toBe('Region default (A4)');
      expect(screen.getByTestId('partner-billing-document-page-size-source').textContent).toMatch(/no country/i);
    });

    it('an explicit choice loads as that choice, and going back to the region default saves null', async () => {
      fetchMock.mockImplementation(async (_input: string, opts?: RequestInit) => (
        opts?.method === 'PATCH' ? json({ data: {} }) : loaded({ documentPageSize: 'letter', documentPageSizeChoice: 'letter' })));
      renderPage();
      await gotoDocumentsTab();
      await waitFor(() => expect(screen.getByTestId('partner-billing-document-page-size')).toBeInTheDocument());
      expect((screen.getByTestId('partner-billing-document-page-size') as HTMLSelectElement).value).toBe('letter');
      expect(screen.queryByTestId('partner-billing-document-page-size-source')).toBeNull();
      fireEvent.change(screen.getByTestId('partner-billing-document-page-size'), { target: { value: '' } });
      fireEvent.click(screen.getByTestId('partner-billing-save'));
      await waitFor(() => expect(patchBody()).toBeTruthy());
      expect(patchBody()).toHaveProperty('documentPageSize', null);
    });
  });

  // #3430: a scheme-less website is refused by the API with only the wire field
  // named, so it is flagged at the field, on the Documents tab, and never sent.
  describe('billingWebsite scheme guard', () => {
    const loaded = (billingWebsite: string | null) => json({
      currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV',
      invoiceTermsDays: 30, invoiceFooter: null, billingWebsite,
    });

    it('flags a legacy scheme-less value loaded from the server, which does not stop another change', async () => {
      fetchMock.mockResolvedValue(loaded('acme.test'));
      renderPage();
      await gotoDocumentsTab();
      await waitFor(() => expect(screen.getByTestId('partner-billing-website')).toBeInTheDocument());

      expect(screen.getByTestId('partner-billing-website-error')).toBeInTheDocument();
      const input = screen.getByTestId('partner-billing-website');
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(input.getAttribute('aria-describedby')).toBe('pb-website-error');

      fireEvent.change(screen.getByTestId('partner-billing-phone'), { target: { value: '555' } });
      fireEvent.click(screen.getByTestId('partner-billing-save'));
      await waitFor(() => {
        const patch = fetchMock.mock.calls.find((c) => (c[1] as RequestInit)?.method === 'PATCH');
        expect(JSON.parse(String(patch![1]!.body))).toEqual({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, billingPhone: '555' });
      });
    });

    it('leads from another tab to the wrong website instead of a disabled Save', async () => {
      fetchMock.mockResolvedValue(loaded(null));
      renderPage();
      await gotoDocumentsTab();
      fireEvent.change(await screen.findByTestId('partner-billing-website'), { target: { value: 'acme.test' } });
      await selectTab('defaults');
      const save = screen.getByTestId('partner-billing-save');
      expect(save).toBeEnabled();
      const before = fetchMock.mock.calls.length;
      fireEvent.click(save);
      expect(await screen.findByTestId('partner-billing-website-error')).toBeInTheDocument();
      expect(window.location.hash).toBe('#documents');
      // Nothing at all: the save starts with a read of the settings.
      expect(fetchMock.mock.calls).toHaveLength(before);
    });

    it('takes no more typing while it saves, because the answer replaces the fields', async () => {
      fetchMock.mockResolvedValue(loaded(null));
      renderPage();
      await gotoDocumentsTab();
      const website = await screen.findByTestId('partner-billing-website');
      fireEvent.change(website, { target: { value: 'https://acme.test' } });
      let answer!: (r: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
      fireEvent.click(screen.getByTestId('partner-billing-save'));
      await waitFor(() => expect(website).toBeDisabled());
      await act(async () => answer(loaded(null)));
      await waitFor(() => expect(screen.getByTestId('partner-billing-website')).toBeEnabled());
    });

    it.each(['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd'])(
      'flags %j typed into the field',
      async (value) => {
        fetchMock.mockResolvedValue(loaded(null));
        renderPage();
        await gotoDocumentsTab();
        await waitFor(() => expect(screen.getByTestId('partner-billing-website')).toBeInTheDocument());

        fireEvent.change(screen.getByTestId('partner-billing-website'), { target: { value } });
        expect(screen.getByTestId('partner-billing-website-error')).toBeInTheDocument();
        fireEvent.click(screen.getByTestId('partner-billing-save'));
        expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
      },
    );

    it('clears the error once corrected', async () => {
      fetchMock.mockResolvedValue(loaded('acme.test'));
      renderPage();
      await gotoDocumentsTab();
      await waitFor(() => expect(screen.getByTestId('partner-billing-website-error')).toBeInTheDocument());

      fireEvent.change(screen.getByTestId('partner-billing-website'), { target: { value: 'https://acme.test' } });
      expect(screen.queryByTestId('partner-billing-website-error')).toBeNull();
    });

    it('does not flag an empty website', async () => {
      fetchMock.mockResolvedValue(loaded(null));
      renderPage();
      await gotoDocumentsTab();
      await waitFor(() => expect(screen.getByTestId('partner-billing-website')).toBeInTheDocument());
      expect(screen.queryByTestId('partner-billing-website-error')).toBeNull();
      expect((screen.getByTestId('partner-billing-save') as HTMLButtonElement).disabled).toBe(false);
    });
  });
});

function feeView(enabled=true){
  const effective={autopayOffsetDays:{value:0,source:'default'},autopayOffsetRule:{value:'later',source:'default'},
    autopayCap:{value:{enabled:false},source:'default'},achMode:{value:'ach_preferred',source:'default'},
    cardFeeBps:{value:300,source:'partner'},achFeeAmount:{value:'2.50',source:'partner'},feeAttested:true,
    remindersEnabled:{value:false,source:'default'},reminderBeforeDueDays:{value:3,source:'default'},
    reminderRepeatDays:{value:null,source:'default'},overdueReminderEveryDays:{value:7,source:'default'}};
  return {autopayEnabled:enabled,effective,inherited:effective,values:{autopayOffsetDays:null,autopayOffsetRule:null,
    autopayCapEnabled:null,autopayCapAmount:null,autopayCapCurrency:null,achMode:null,cardFeeBps:null,achFeeAmount:null}};
}

describe('PartnerBillingSettingsPage billing defaults validation', () => {
  const profile = { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 };
  const patchCalls = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');

  beforeEach(() => {
    vi.clearAllMocks();
    canWrite = true;
    canManagePartnerWide = true;
    window.location.hash = '';
  });

  it.each(['150', '-5'])('shows an inline error and sends nothing for tax rate %s', async (bad) => {
    fetchMock.mockResolvedValue(json(profile));
    renderPage();
    fireEvent.change(await screen.findByTestId('partner-billing-tax'), { target: { value: bad } });
    await userEvent.click(screen.getByTestId('partner-billing-save'));
    expect(await screen.findByTestId('partner-billing-tax-error')).toBeInTheDocument();
    expect(screen.getByTestId('partner-billing-tax')).toHaveAttribute('aria-invalid', 'true');
    expect(patchCalls()).toHaveLength(0);
  });

  it.each(['2.5', '400', '-1', ''])('shows an inline error and sends nothing for payment terms %j', async (bad) => {
    fetchMock.mockResolvedValue(json(profile));
    renderPage();
    fireEvent.change(await screen.findByTestId('partner-billing-terms-days'), { target: { value: bad } });
    await userEvent.click(screen.getByTestId('partner-billing-save'));
    expect(await screen.findByTestId('partner-billing-terms-days-error')).toBeInTheDocument();
    expect(patchCalls()).toHaveLength(0);
  });

  it('sends the request, converting percent to a fraction, when values are valid', async () => {
    fetchMock.mockResolvedValue(json(profile));
    renderPage();
    fireEvent.change(await screen.findByTestId('partner-billing-tax'), { target: { value: '8.5' } });
    fireEvent.change(screen.getByTestId('partner-billing-terms-days'), { target: { value: '45' } });
    await userEvent.click(screen.getByTestId('partner-billing-save'));
    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    const body = JSON.parse((patchCalls()[0][1] as RequestInit).body as string);
    expect(body.defaultTaxRate).toBeCloseTo(0.085);
    expect(body.invoiceTermsDays).toBe(45);
    expect(screen.queryByTestId('partner-billing-tax-error')).not.toBeInTheDocument();
  });

  it('sends only what was changed here, and what the request needs as it is stored by now', async () => {
    let stored: Record<string, unknown> = { ...profile, invoiceFooter: 'Old footer', billingPhone: '1' };
    fetchMock.mockImplementation(async () => json(stored));
    renderPage();
    fireEvent.change(await screen.findByTestId('partner-billing-tax'), { target: { value: '8' } });
    // Meanwhile a colleague changes other fields.
    stored = { ...stored, invoiceFooter: 'New footer', invoiceTermsDays: 14, currencyCode: 'EUR' };
    await userEvent.click(screen.getByTestId('partner-billing-save'));
    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    expect(JSON.parse(String((patchCalls()[0][1] as RequestInit).body))).toEqual({
      defaultTaxRate: 0.08, currencyCode: 'EUR', invoiceNumberPrefix: 'INV', invoiceTermsDays: 14,
    });
  });

  it('saves nothing when the stored values cannot be read first', async () => {
    fetchMock.mockResolvedValue(json(profile));
    renderPage();
    fireEvent.change(await screen.findByTestId('partner-billing-tax'), { target: { value: '8' } });
    fetchMock.mockResolvedValue(json({ error: 'x' }, false, 500));
    await userEvent.click(screen.getByTestId('partner-billing-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(patchCalls()).toHaveLength(0);
    expect(screen.getByTestId('partner-billing-tax')).toHaveValue(8);
  });

  it('maps a server field-level 400 onto the matching input instead of raw zod text', async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      (init as RequestInit | undefined)?.method === 'PATCH'
        ? json({ error: 'defaultTaxRate: Too big: expected number to be <=1', details: { formErrors: [], fieldErrors: { defaultTaxRate: ['Too big: expected number to be <=1'] } } }, false, 400)
        : json(profile));
    renderPage();
    await screen.findByTestId('partner-billing-tax');
    await userEvent.click(screen.getByTestId('partner-billing-save'));
    expect(await screen.findByTestId('partner-billing-tax-error')).toBeInTheDocument();
    expect(JSON.stringify(showToast.mock.calls)).not.toContain('Too big');
  });
});

describe('PartnerBillingSettingsPage: unsaved edits', () => {
  const partner = { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 };
  beforeEach(() => {
    vi.clearAllMocks();
    canWrite = true;
    canManagePartnerWide = true;
    window.location.hash = '';
    fetchMock.mockImplementation(async (path) => json(String(path).endsWith('/payment-settings') ? feeView() : partner));
  });

  it('asks before leaving while a default is changed, not once it is put back', async () => {
    renderPage();
    const prefix = await screen.findByDisplayValue('INV');
    expect(asksBeforeLeaving()).toBe(false);
    fireEvent.change(prefix, { target: { value: 'BILL' } });
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(prefix, { target: { value: 'INV' } });
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('a failed save still asks, a stored one does not', async () => {
    renderPage();
    fireEvent.change(await screen.findByDisplayValue('INV'), { target: { value: 'BILL' } });
    fetchMock.mockImplementation(async (_path, init) =>
      init?.method === 'PATCH' ? json({ error: 'x' }, false, 500) : json(partner));
    fireEvent.click(screen.getByTestId('partner-billing-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expect(screen.getByTestId('partner-billing-save')).toBeEnabled());
    expect(asksBeforeLeaving()).toBe(true);

    fetchMock.mockImplementation(async (_path, init) =>
      json(init?.method === 'PATCH' ? {} : { ...partner, invoiceNumberPrefix: 'BILL' }));
    fireEvent.click(screen.getByTestId('partner-billing-save'));
    await waitFor(() => expect(asksBeforeLeaving()).toBe(false));
    expect(await screen.findByDisplayValue('BILL')).toBeInTheDocument();
  });

  it('asks before the Payments tab is left with edits, not before a tab whose edits the page keeps', async () => {
    renderPage();
    fireEvent.change(await screen.findByDisplayValue('INV'), { target: { value: 'BILL' } });
    await selectTab('payments');
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    fireEvent.change(await screen.findByTestId('autopay-offset-days'), { target: { value: '9' } });
    await selectTab('defaults');
    await screen.findByTestId('settings-discard-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(screen.getByTestId('autopay-offset-days')).toHaveValue(9);
    expect(window.location.hash).toBe('#payments');

    await selectTab('defaults');
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(await screen.findByDisplayValue('BILL')).toBeInTheDocument();
  });
});

describe('PartnerBillingSettingsPage: a later read keeps the page', () => {
  const stored = { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 };
  beforeEach(() => {
    vi.clearAllMocks(); canWrite = true; canManagePartnerWide = true; window.location.hash = '';
  });
  const open = async () => {
    fetchMock.mockResolvedValue(json(stored));
    const user = userEvent.setup();
    renderPage();
    const prefix = await screen.findByTestId('partner-billing-prefix');
    await user.clear(prefix);
    await user.type(prefix, 'ACME');
    const save = screen.getByTestId('partner-billing-save');
    act(() => save.focus());
    return { user, prefix, save };
  };
  /** The write is answered at once, the read after it when the test says so. */
  const holdReadAfterWrite = () => {
    const read = held<Response>();
    let written = false;
    fetchMock.mockImplementation(async (_url, init) => {
      if (init?.method === 'PATCH') { written = true; return json({ data: {} }); }
      return written ? read.promise : json(stored);
    });
    return read;
  };
  const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');

  it('after Save: the fields and the focus stay, and one press counts', async () => {
    const { user, prefix, save } = await open();
    const read = holdReadAfterWrite();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(prefix).toBeInTheDocument();
    expectWaiting(save);
    await user.keyboard('{Enter}');
    await act(async () => { read.answer(json({ ...stored, invoiceNumberPrefix: 'ACME-2' })); });
    await waitFor(() => expectReady(save));
    expect(save).toHaveFocus();
    expect(prefix).toBeInTheDocument();
    // What the server made of it is shown, and is no change of this person.
    expect(prefix).toHaveValue('ACME-2');
    expect(asksBeforeLeaving()).toBe(false);
    expect(patches()).toHaveLength(1);
  });

  it('keeps what was saved when that read fails', async () => {
    const { user, prefix, save } = await open();
    const read = holdReadAfterWrite();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(patches()).toHaveLength(1));
    await act(async () => { read.answer(json({}, false)); });
    await waitFor(() => expectReady(save));
    expect(save).toHaveFocus();
    expect(prefix).toHaveValue('ACME');
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('keeps the focus through Retry of the first read', async () => {
    fetchMock.mockResolvedValue(json({}, false));
    const user = userEvent.setup();
    renderPage();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const read = held<Response>();
    fetchMock.mockReturnValue(read.promise);
    act(() => retry.focus());
    await user.keyboard('{Enter}');
    expectWaiting(retry);
    await act(async () => { read.answer(json(stored)); });
    await screen.findByTestId('partner-billing-prefix');
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });
});
