import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction, handleActionError } from '../../lib/runAction';
import { currencyLabel, currencyOptions } from '@/lib/currencies';
import { useOrgBillingProfile } from './OrgBillingProfile';
import { pctFromFraction } from './invoiceTypes';
import { usePaymentSettings } from './PaymentsSettingsTab';
import OrgPaymentsSettingsSection from './OrgPaymentsSettingsSection';
import OrgAutopayCard from './OrgAutopayCard';
import { usePermissions } from '../../lib/permissions';
import PermissionFieldset, { ReadOnlyNote, useMayChange } from '../settings/PermissionFieldset';
import InheritedField from '../shared/InheritedField';
import { useReportDirty } from '../settings/useReportDirty';
import { useDiscardGuard } from '../settings/useDiscardGuard';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

/** Mirror of the API's `OrgCurrencyImpact` (apps/api/src/services/orgCurrencyService.ts).
 *  Every group is keyed on the ROW's own stamped currency — amounts are never
 *  summed across currencies, and nothing here is ever converted. */
interface OrgCurrencyImpactGroup {
  currencyCode: string;
  documents: { draftInvoices: number; draftQuotes: number; sentQuotes: number; viewedQuotes: number };
  contracts: { draft: number; active: number; paused: number };
  billables: {
    monetaryTimeSnapshots: number; readyTimeEntries: number; runningTimeEntries: number;
    currentlyNonBillableTimeEntries: number; missingRateTimeEntries: number; laborAmount: string | null;
    monetaryPartSnapshots: number; readyParts: number; currentlyNonBillableParts: number; partAmount: string;
  };
  recovery: { kind: 'assemble_draft'; currencyCode: string };
}

interface OrgCurrencyImpact {
  orgId: string;
  currentCurrencyCode: string;
  targetCurrencyCode: string;
  changeRequired: boolean;
  impactsByCurrency: OrgCurrencyImpactGroup[];
  configurationWarnings: {
    assignedBillingProfile: { id: string | null; currencyCode: string | null; currencyMismatch: boolean };
    orgCatalogOverridesSkipped: number;
    /** Unbilled time with hours but no hourly rate, stamped in the TARGET
     *  currency or unstamped — NOT stranded by the change, so it is reported on
     *  its own line and never as a "assemble a draft in X" group (#3778). */
    rateLessTimeEntries: number;
  };
}

/** Body of a 409 ORG_CURRENCY_CHANGED — the optimistic precondition lost a race
 *  with another writer, and the server hands back the CURRENT code plus a fresh
 *  summary so the user re-confirms against reality instead of blind-retrying. */
function staleCurrencyDetails(err: unknown): { currentCurrencyCode: string; impact: OrgCurrencyImpact } | null {
  if (!(err instanceof ActionError) || err.status !== 409 || err.code !== 'ORG_CURRENCY_CHANGED') return null;
  const details = (err.body as { details?: unknown } | undefined)?.details as
    { currentCurrencyCode?: unknown; impact?: unknown } | undefined;
  if (!details || typeof details.currentCurrencyCode !== 'string' || !details.impact) return null;
  return { currentCurrencyCode: details.currentCurrencyCode, impact: details.impact as OrgCurrencyImpact };
}

interface OrgBilling {
  currencyCode: string | null;
  taxId: string | null;
  taxExempt: boolean;
  taxRate: string | null;
  /** Additive field from GET /orgs/organizations/:id (settings consolidation,
   *  W02-WEB / M10) — the partner's `defaultTaxRate`, already resolved in the
   *  ambient request context. Used ONLY to label the blank-rate placeholder
   *  with the inherited value (settings rule 4); never sent back on save. */
  partnerDefaultTaxRate: string | null;
  /** Org payment-terms override (#6229); null = inherit the partner default. */
  invoiceTermsDays?: number | null;
  /** Additive field from GET /orgs/organizations/:id (#6229) — the partner's
   *  `invoiceTermsDays`, shown as the inherited value. Never sent back. */
  partnerDefaultInvoiceTermsDays?: number | null;
  /** Additive field from GET /orgs/organizations/:id (#7510) — the partner's
   *  currency. NOT an inherited value: the org's own currency is NOT NULL and
   *  was stamped at creation. Shown only to say the partner default applies to
   *  new organizations. Never sent back. */
  partnerDefaultCurrencyCode?: string | null;
  /** Read-only projection of the org's billing contact — the org-level contact
   *  holding the Billing role. Edited in the org record's Contacts tab only. */
  billingContact: { email?: string | null; name?: string | null; phone?: string | null } | null;
  billingAddressLine1: string | null;
  billingAddressLine2: string | null;
  billingAddressCity: string | null;
  billingAddressRegion: string | null;
  billingAddressPostalCode: string | null;
  billingAddressCountry: string | null;
}

interface Props {
  orgId: string;
  /** Told when the form starts and stops holding unsaved values. */
  onDirty?: (dirty?: boolean) => void;
}

export default function OrgBillingSettings({ orgId, onDirty }: Props) {
  const paymentSettings = usePaymentSettings(orgId);
  const { can } = usePermissions();
  const mayChange = useMayChange('invoices', 'write');
  // The payment settings have a route of their own, and Save sends each part only with its right.
  const canManageAutopay = can('billing', 'manage');
  // Either right opens the read. Without both it is refused, and no second attempt helps.
  const mayReadInvoices = useMayChange('invoices', 'read');
  const mayManageBilling = useMayChange('billing', 'manage');
  const mayReadPayments = mayReadInvoices || mayManageBilling;
  const { t, i18n } = useTranslation('billing');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);

  // Multi-currency wave 6 (#3778). `currencyCode` is the STORED value (the
  // optimistic precondition sent back to the server); `selectedCurrency` is what
  // the <select> shows. They diverge only while the confirmation panel is open —
  // selecting a code previews, it never mutates.
  const [currencyCode, setCurrencyCode] = useState('');
  const [selectedCurrency, setSelectedCurrency] = useState('');
  const [impact, setImpact] = useState<OrgCurrencyImpact | null>(null);
  const [impactLoading, setImpactLoading] = useState(false);
  const [impactError, setImpactError] = useState(false);
  const [currencyPanelOpen, setCurrencyPanelOpen] = useState(false);
  const [currencyStale, setCurrencyStale] = useState(false);
  const [changingCurrency, setChangingCurrency] = useState(false);
  const billingProfile = useOrgBillingProfile(orgId, currencyCode, saving || changingCurrency);

  const [taxId, setTaxId] = useState('');
  const [taxExempt, setTaxExempt] = useState(false);
  const [taxPercent, setTaxPercent] = useState('');
  const [partnerDefaultTaxRate, setPartnerDefaultTaxRate] = useState<string | null>(null);
  const [termsDays, setTermsDays] = useState('');
  const [partnerDefaultTermsDays, setPartnerDefaultTermsDays] = useState<number | null>(null);
  const [partnerDefaultCurrency, setPartnerDefaultCurrency] = useState<string | null>(null);
  const [billingContact, setBillingContact] = useState<OrgBilling['billingContact']>(null);
  const [line1, setLine1] = useState('');
  const [line2, setLine2] = useState('');
  const [city, setCity] = useState('');
  const [region, setRegion] = useState('');
  const [postal, setPostal] = useState('');
  const [country, setCountry] = useState('');
  // The fields as loaded, in the order of `formState` below.
  const [loadedForm, setLoadedForm] = useState('');

  // Only the answer to the newest question is shown, and none after the panel closed.
  const previewRequest = useRef(0);
  const closeCurrencyPanel = useCallback(() => {
    previewRequest.current += 1;
    setCurrencyPanelOpen(false);
    setImpactLoading(false);
    setImpact(null);
    setImpactError(false);
    setCurrencyStale(false);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const res = await fetchWithAuth(`/orgs/organizations/${orgId}`);
      if (res.status === 401) return UNAUTHORIZED();
      if (!res.ok) throw new Error('load failed');
      const o = (await res.json()) as OrgBilling;
      setCurrencyCode(o.currencyCode ?? '');
      setSelectedCurrency(o.currencyCode ?? '');
      // The preview was for the code this read has just replaced.
      closeCurrencyPanel();
      // `?? ''` not `|| ''`: an override of 0 (due on receipt) must load as "0".
      const terms = String(o.invoiceTermsDays ?? '');
      setTaxId(o.taxId ?? '');
      setTaxExempt(Boolean(o.taxExempt));
      setTaxPercent(pctFromFraction(o.taxRate));
      setPartnerDefaultTaxRate(o.partnerDefaultTaxRate ?? null);
      setTermsDays(terms);
      setPartnerDefaultTermsDays(o.partnerDefaultInvoiceTermsDays ?? null);
      setPartnerDefaultCurrency(o.partnerDefaultCurrencyCode ?? null);
      setBillingContact(o.billingContact ?? null);
      setLine1(o.billingAddressLine1 ?? '');
      setLine2(o.billingAddressLine2 ?? '');
      setCity(o.billingAddressCity ?? '');
      setRegion(o.billingAddressRegion ?? '');
      setPostal(o.billingAddressPostalCode ?? '');
      setCountry(o.billingAddressCountry ?? '');
      setLoadedForm(JSON.stringify([
        o.taxId ?? '', Boolean(o.taxExempt), pctFromFraction(o.taxRate), terms,
        o.billingAddressLine1 ?? '', o.billingAddressLine2 ?? '', o.billingAddressCity ?? '',
        o.billingAddressRegion ?? '', o.billingAddressPostalCode ?? '', o.billingAddressCountry ?? '',
      ]));
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [orgId, closeCurrencyPanel]);

  useEffect(() => { void load(); }, [load]);

  const formState = JSON.stringify([taxId, taxExempt, taxPercent, termsDays, line1, line2, city, region, postal, country]);
  useReportDirty(!loading && !loadError && (formState !== loadedForm
    || billingProfile.billingProfileId !== undefined
    || (canManageAutopay && paymentSettings.changed)), onDirty);

  /** Advisory, read-only preview. Never a blocker and never a promise — rows can
   *  be created between this preview and the change (the server-side org SHARE
   *  barrier, not this count, is what makes the cutover exact). */
  const previewCurrency = useCallback(async (code: string) => {
    const request = ++previewRequest.current;
    const isCurrent = () => previewRequest.current === request;
    setCurrencyPanelOpen(true);
    setCurrencyStale(false);
    setImpact(null);
    setImpactError(false);
    setImpactLoading(true);
    try {
      const res = await fetchWithAuth(
        `/orgs/${orgId}/billing-settings/currency-impact?currencyCode=${encodeURIComponent(code)}`,
        // The org is already in the PATH, and the query schema is `.strict()` —
        // letting fetchWithAuth append the org-switcher's `orgId` (which need
        // not even be this org) 400s the request and the panel degrades to
        // "summary could not be loaded". Caught by the wave-6 browser slice
        // (e2e-tests/tests/multi-currency.spec.ts); unit tests mock
        // fetchWithAuth and cannot see the injection.
        { skipOrgIdInjection: true });
      if (res.status === 401) return UNAUTHORIZED();
      if (!res.ok) throw new Error('impact failed');
      const body = (await res.json()) as { data: OrgCurrencyImpact };
      if (!body.data) throw new Error('impact shape');
      if (isCurrent()) setImpact(body.data);
    } catch {
      if (isCurrent()) setImpactError(true);
    } finally {
      if (isCurrent()) setImpactLoading(false);
    }
  }, [orgId]);

  /** Cancel reverts the <select> to the STORED code — an abandoned preview must
   *  not leave the form showing a currency the organization does not have. */
  const cancelCurrencyChange = useCallback(() => {
    setSelectedCurrency(currencyCode);
    closeCurrencyPanel();
  }, [currencyCode, closeCurrencyPanel]);

  const onSelectCurrency = useCallback((code: string) => {
    setSelectedCurrency(code);
    if (code === currencyCode) { closeCurrencyPanel(); return; }
    void previewCurrency(code);
  }, [currencyCode, closeCurrencyPanel, previewCurrency]);

  /** The ONLY mutation on this panel. Payload is currency-ONLY: the service
   *  rejects any other field alongside `currencyCode` (wave-6 plan, Task 11). */
  const confirmCurrencyChange = useCallback(async () => {
    if (changingCurrency || !selectedCurrency || selectedCurrency === currencyCode) return;
    setChangingCurrency(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/orgs/${orgId}/billing-settings`, {
          method: 'PATCH',
          body: JSON.stringify({
            currencyCode: selectedCurrency,
            expectedCurrentCurrencyCode: currencyCode,
            confirmSnapshotRetention: true,
          }),
        }),
        errorFallback: t('orgBillingSettings.currency.changeError'),
        successMessage: t('orgBillingSettings.currency.changeSuccess'),
        onUnauthorized: UNAUTHORIZED,
      });
      closeCurrencyPanel();
      void load();
    } catch (err) {
      const stale = staleCurrencyDetails(err);
      if (stale) {
        // Keep the panel OPEN against the server's fresh summary and re-arm the
        // precondition with the code the server says is current — confirming
        // again is a deliberate second decision, not a silent retry.
        setCurrencyCode(stale.currentCurrencyCode);
        previewRequest.current += 1;
        setImpactLoading(false);
        setImpact(stale.impact);
        setImpactError(false);
        setCurrencyStale(true);
        return;
      }
      handleActionError(err, t('orgBillingSettings.currency.changeError'));
    } finally {
      setChangingCurrency(false);
    }
  }, [changingCurrency, selectedCurrency, currencyCode, orgId, t, closeCurrencyPanel, load]);

  // The change reads the settings again, which replaces what was typed and not saved.
  const { requestClose: requestCurrencyChange, discardDialog } = useDiscardGuard({
    dirty: formState !== loadedForm,
    holdsPage: false,
    onClose: () => void confirmCurrencyChange(),
  });

  // Same 0–365 whole-day bounds as the shared validator and the DB CHECK.
  const termsTrimmed = termsDays.trim();
  const termsDaysInvalid = termsTrimmed !== ''
    && !(/^\d+$/.test(termsTrimmed) && Number(termsTrimmed) <= 365);

  const paymentSettingsBlockSave = canManageAutopay && !!paymentSettings.view &&
    (paymentSettings.invalid || paymentSettings.saving);
  const save = useCallback(async () => {
    if (saving || termsDaysInvalid || paymentSettingsBlockSave) return;
    setSaving(true);
    try {
      // Sends the payment-settings PUT only when one of them changed; changing
      // one asks for a second-factor confirmation first. Closing that
      // confirmation cancels the whole Save, so nothing is half-saved.
      if (canManageAutopay && paymentSettings.view && paymentSettings.reminders
        && await paymentSettings.save() === 'cancelled') return;
      if (!mayChange) return;
      const pct = taxPercent.trim();
      await runAction({
        request: () => fetchWithAuth(`/orgs/${orgId}/billing-settings`, {
          method: 'PATCH',
          body: JSON.stringify({
            billingProfileId: billingProfile.billingProfileId,
            taxId: taxId.trim() === '' ? null : taxId.trim(),
            taxExempt,
            taxRate: pct === '' ? null : Number(pct) / 100,
            // Blank = inherit the partner default → null, never ''.
            invoiceTermsDays: termsDays.trim() === '' ? null : Number(termsDays.trim()),
            // No billingContact* fields: the billing contact is a contact, and
            // contacts have one home (the org record's Contacts tab). Sending
            // them from here re-wrote whichever contact the API resolved on
            // every Save, including tax-only saves.
            billingAddressLine1: line1.trim() === '' ? null : line1,
            billingAddressLine2: line2.trim() === '' ? null : line2,
            billingAddressCity: city.trim() === '' ? null : city,
            billingAddressRegion: region.trim() === '' ? null : region,
            billingAddressPostalCode: postal.trim() === '' ? null : postal,
            billingAddressCountry: country.trim() === '' ? null : country.trim().toUpperCase(),
          }),
        }),
        errorFallback: t('orgBillingSettings.saveError'),
        successMessage: t('orgBillingSettings.saveSuccess'),
        onUnauthorized: UNAUTHORIZED,
      });
      if (billingProfile.billingProfileId !== undefined) billingProfile.markSaved();
      void load();
    } catch (err) {
      handleActionError(err, t('orgBillingSettings.saveError'));
    } finally {
      setSaving(false);
    }
  }, [paymentSettings, paymentSettingsBlockSave, canManageAutopay, mayChange, saving, termsDaysInvalid, termsDays, taxId, taxExempt, taxPercent, line1, line2, city, region, postal, country, orgId, load, billingProfile.billingProfileId, billingProfile.markSaved, t]);

  if (loading) return <p className="text-sm text-muted-foreground">{t('orgBillingSettings.loading')}</p>;
  if (loadError) {
    return (
      <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-billing-load-error">
        {t('orgBillingSettings.loadError')}{' '}
        <button type="button" onClick={() => void load()} className="underline hover:text-foreground">{t('common:actions.retry')}</button>
      </div>
    );
  }

  const inputCls = 'mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm';

  const countRow = (code: string, key: string, label: string, value: number) => (
    <div className="flex items-baseline justify-between gap-4 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums" data-testid={`org-billing-impact-${code}-${key}`}>{value}</span>
    </div>
  );

  return (
    <div className="space-y-6" data-testid="org-billing-settings">
      <ReadOnlyNote allowed={mayChange || canManageAutopay} className="" />
      {/* Multi-currency wave 6 (#3778). Selecting a code previews; only the
          confirmation panel below mutates, with a currency-ONLY payload. */}
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('orgBillingSettings.currency.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('orgBillingSettings.currency.description')}</p>
        <div className="grid gap-6 sm:grid-cols-2">
        <div className="mt-4">
          <label className="text-sm font-medium" htmlFor="ob-currency">{t('orgBillingSettings.currency.label')}</label>
          {/* An already-stored off-list code stays selectable via currencyOptions
              so an existing setting is never silently reset (#3204 precedent). */}
          <select
            id="ob-currency" value={selectedCurrency}
            onChange={(e) => onSelectCurrency(e.target.value)}
            data-testid="org-billing-currency"
            disabled={!mayChange || changingCurrency}
            aria-describedby={partnerDefaultCurrency ? 'ob-currency-partner-default' : undefined}
            className={inputCls}
          >
            {currencyOptions(currencyCode).map((code) => (
              <option key={code} value={code}>{currencyLabel(code, i18n.language)}</option>
            ))}
          </select>
          {/* #7510 (settings rule 3): currency is the stated exception to
              partner → org inheritance — say so where it applies. */}
          {partnerDefaultCurrency && (
            <p id="ob-currency-partner-default" data-testid="org-billing-currency-partner-default" className="mt-1 text-xs text-muted-foreground">
              {t('orgBillingSettings.currency.partnerDefault', { currency: partnerDefaultCurrency })}
            </p>
          )}
        </div>

        {billingProfile.panel}
        </div>

        {currencyPanelOpen && (
          <div className="mt-4 rounded-md border border-amber-500/40 bg-amber-500/5 p-4" data-testid="org-billing-currency-panel">
            <h3 className="text-sm font-semibold">
              {t('orgBillingSettings.currency.panelTitle', { currency: selectedCurrency })}
            </h3>

            {currencyStale && (
              <p className="mt-2 text-sm font-medium text-amber-700 dark:text-amber-400" data-testid="org-billing-currency-stale">
                {t('orgBillingSettings.currency.stale', { currency: currencyCode })}
              </p>
            )}

            {impactLoading && (
              <p className="mt-2 text-sm text-muted-foreground" data-testid="org-billing-currency-loading">
                {t('orgBillingSettings.currency.loading', { currency: selectedCurrency })}
              </p>
            )}
            {impactError && (
              <p className="mt-2 text-sm text-destructive" data-testid="org-billing-currency-error">
                {t('orgBillingSettings.currency.error')}{' '}
                <button type="button" onClick={() => void previewCurrency(selectedCurrency)} disabled={changingCurrency} data-testid="org-billing-currency-retry" className="underline hover:no-underline disabled:opacity-50">
                  {t('common:actions.retry')}
                </button>
              </p>
            )}

            {impact && (
              <div className="mt-3 space-y-4">
                {impact.impactsByCurrency.length === 0 && (
                  <p className="text-sm text-muted-foreground" data-testid="org-billing-currency-none">
                    {t('orgBillingSettings.currency.none')}
                  </p>
                )}
                {impact.impactsByCurrency.map((g) => (
                  <div key={g.currencyCode} className="rounded-md border bg-background p-3" data-testid={`org-billing-currency-group-${g.currencyCode}`}>
                    <h4 className="text-sm font-semibold">
                      {t('orgBillingSettings.currency.groupTitle', { currency: g.currencyCode })}
                    </h4>
                    <div className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
                      {countRow(g.currencyCode, 'draftInvoices', t('orgBillingSettings.currency.counts.draftInvoices'), g.documents.draftInvoices)}
                      {countRow(g.currencyCode, 'draftQuotes', t('orgBillingSettings.currency.counts.draftQuotes'), g.documents.draftQuotes)}
                      {countRow(g.currencyCode, 'sentQuotes', t('orgBillingSettings.currency.counts.sentQuotes'), g.documents.sentQuotes)}
                      {countRow(g.currencyCode, 'viewedQuotes', t('orgBillingSettings.currency.counts.viewedQuotes'), g.documents.viewedQuotes)}
                      {countRow(g.currencyCode, 'draftContracts', t('orgBillingSettings.currency.counts.draftContracts'), g.contracts.draft)}
                      {countRow(g.currencyCode, 'activeContracts', t('orgBillingSettings.currency.counts.activeContracts'), g.contracts.active)}
                      {countRow(g.currencyCode, 'pausedContracts', t('orgBillingSettings.currency.counts.pausedContracts'), g.contracts.paused)}
                      {countRow(g.currencyCode, 'timeEntries', t('orgBillingSettings.currency.counts.timeEntries'), g.billables.monetaryTimeSnapshots)}
                      {countRow(g.currencyCode, 'parts', t('orgBillingSettings.currency.counts.parts'), g.billables.monetaryPartSnapshots)}
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {t('orgBillingSettings.currency.timeDetail', {
                        ready: g.billables.readyTimeEntries, running: g.billables.runningTimeEntries,
                        nonBillable: g.billables.currentlyNonBillableTimeEntries, missingRate: g.billables.missingRateTimeEntries,
                      })}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('orgBillingSettings.currency.partsDetail', {
                        ready: g.billables.readyParts, nonBillable: g.billables.currentlyNonBillableParts,
                      })}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('orgBillingSettings.currency.amounts', {
                        labor: `${g.billables.laborAmount ?? '0.00'} ${g.currencyCode}`,
                        parts: `${g.billables.partAmount} ${g.currencyCode}`,
                      })}
                    </p>
                    {/* The spec §7 recovery path: an explicit same-currency
                        assembly, never a conversion or a restamp. */}
                    <p className="mt-2 text-sm" data-testid={`org-billing-currency-recovery-${g.currencyCode}`}>
                      {t('orgBillingSettings.currency.recovery', { currency: g.currencyCode })}
                    </p>
                  </div>
                ))}

                {impact.configurationWarnings.rateLessTimeEntries > 0 && (
                  <p className="text-sm text-muted-foreground" data-testid="org-billing-currency-rate-less">
                    {t('orgBillingSettings.currency.rateLess', { count: impact.configurationWarnings.rateLessTimeEntries })}
                  </p>
                )}

                <div>
                  <h4 className="text-sm font-semibold">{t('orgBillingSettings.currency.warningsTitle')}</h4>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                    {impact.configurationWarnings.assignedBillingProfile.currencyMismatch && (
                      <li data-testid="org-billing-currency-warning-rate">
                        {t('orgBillingProfile.currencyWarning', {
                          currency: impact.configurationWarnings.assignedBillingProfile.currencyCode ?? '',
                        })}
                      </li>
                    )}
                    {impact.configurationWarnings.orgCatalogOverridesSkipped > 0 && (
                      <li data-testid="org-billing-currency-warning-overrides">
                        {t('orgBillingSettings.currency.warningOverrides', { count: impact.configurationWarnings.orgCatalogOverridesSkipped })}
                      </li>
                    )}
                  </ul>
                </div>
              </div>
            )}

            <p className="mt-3 text-sm" data-testid="org-billing-currency-retention">
              {t('orgBillingSettings.currency.retention')}
            </p>
            <p className="mt-1 text-xs text-muted-foreground" data-testid="org-billing-currency-advisory">
              {t('orgBillingSettings.currency.advisory')}
            </p>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button" onClick={cancelCurrencyChange} disabled={changingCurrency} data-testid="org-billing-currency-cancel"
                className="rounded-md border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50"
              >
                {t('orgBillingSettings.currency.cancel')}
              </button>
              <button
                type="button" onClick={requestCurrencyChange} disabled={!mayChange || changingCurrency || !(impact || impactError)}
                data-testid="org-billing-currency-confirm"
                className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {changingCurrency ? t('orgBillingSettings.currency.changing') : t('orgBillingSettings.currency.confirm')}
              </button>
            </div>
          </div>
        )}
      </section>

      <PermissionFieldset allowed={mayChange} note={canManageAutopay} className="space-y-6">
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('orgBillingSettings.tax.title')}</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <label className="text-sm font-medium" htmlFor="ob-taxid">{t('orgBillingSettings.tax.taxId')}</label>
            <input id="ob-taxid" type="text" maxLength={100} value={taxId} onChange={(e) => setTaxId(e.target.value)} data-testid="org-billing-taxid" className={inputCls} />
          </div>
          <div>
            <InheritedField
              id="ob-taxrate"
              label={t('orgBillingSettings.tax.taxRate')}
              value={taxPercent}
              onChange={setTaxPercent}
              inheritedValue={partnerDefaultTaxRate !== null ? pctFromFraction(partnerDefaultTaxRate) : null}
              inheritedSource={t('orgBillingSettings.tax.partnerDefault')}
              disabled={taxExempt}
              type="number"
              min={0}
              max={100}
              step="0.001"
              data-testid="org-billing-taxrate"
            />
          </div>
        </div>
        <label className="mt-3 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={taxExempt} onChange={(e) => setTaxExempt(e.target.checked)} data-testid="org-billing-exempt" />
          {t('orgBillingSettings.tax.taxExempt')}
        </label>
      </section>

      {/* Settings consolidation W06 (#6229): org override of the partner's
          payment terms. Blank = inherit; frozen as the due date at issue. */}
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('orgBillingSettings.terms.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('orgBillingSettings.terms.description')}</p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <InheritedField
              id="ob-terms-days"
              label={t('orgBillingSettings.terms.paymentTermsDays')}
              value={termsDays}
              onChange={setTermsDays}
              inheritedValue={partnerDefaultTermsDays !== null ? String(partnerDefaultTermsDays) : null}
              inheritedSource={t('orgBillingSettings.terms.partnerDefault')}
              type="number"
              min={0}
              max={365}
              step="1"
              data-testid="org-billing-terms-days"
            />
            {termsDaysInvalid && (
              <p className="mt-1 text-xs text-destructive" data-testid="org-billing-terms-days-error">
                {t('orgBillingSettings.terms.invalid')}
              </p>
            )}
          </div>
        </div>
      </section>
      </PermissionFieldset>

      <section className="rounded-lg border bg-card p-6 shadow-xs" data-testid="org-billing-contact">
        <h2 className="text-lg font-semibold">{t('orgBillingSettings.contact.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('orgBillingSettings.contact.description')}
        </p>
        <div className="mt-4 text-sm">
          {billingContact?.email ? (
            <p data-testid="org-billing-contact-recipient">
              <span className="text-muted-foreground">{t('orgBillingSettings.contact.recipientLabel')}</span>{' '}
              {billingContact.name && <span className="font-medium">{billingContact.name} </span>}
              <span className={billingContact.name ? 'text-muted-foreground' : 'font-medium'}>
                {billingContact.name ? `<${billingContact.email}>` : billingContact.email}
              </span>
            </p>
          ) : billingContact?.name || billingContact?.phone ? (
            // A billing contact exists but invoices cannot be emailed to it —
            // a different fix (add an address) from "nobody has the role".
            <p className="text-destructive" data-testid="org-billing-contact-no-email">
              {t('orgBillingSettings.contact.noEmail', { name: billingContact.name ?? billingContact.phone })}
            </p>
          ) : (
            <p className="text-muted-foreground" data-testid="org-billing-contact-none">
              {t('orgBillingSettings.contact.none')}
            </p>
          )}
        </div>
        <a
          href={`/organizations/${orgId}#contacts`}
          className="mt-3 inline-block text-sm font-medium text-primary underline-offset-4 hover:underline"
          data-testid="org-billing-contact-manage"
        >
          {t('orgBillingSettings.contact.manage')}
        </a>
      </section>

      <PermissionFieldset allowed={mayChange} note={false} className="space-y-6">
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('orgBillingSettings.address.title')}</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="text-sm font-medium" htmlFor="ob-line1">{t('orgBillingSettings.address.line1')}</label>
            <input id="ob-line1" type="text" maxLength={255} value={line1} onChange={(e) => setLine1(e.target.value)} data-testid="org-billing-line1" className={inputCls} />
          </div>
          <div className="sm:col-span-2">
            <label className="text-sm font-medium" htmlFor="ob-line2">{t('orgBillingSettings.address.line2')}</label>
            <input id="ob-line2" type="text" maxLength={255} value={line2} onChange={(e) => setLine2(e.target.value)} data-testid="org-billing-line2" className={inputCls} />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="ob-city">{t('orgBillingSettings.address.city')}</label>
            <input id="ob-city" type="text" maxLength={120} value={city} onChange={(e) => setCity(e.target.value)} data-testid="org-billing-city" className={inputCls} />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="ob-region">{t('orgBillingSettings.address.region')}</label>
            <input id="ob-region" type="text" maxLength={120} value={region} onChange={(e) => setRegion(e.target.value)} data-testid="org-billing-region" className={inputCls} />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="ob-postal">{t('orgBillingSettings.address.postal')}</label>
            <input id="ob-postal" type="text" maxLength={40} value={postal} onChange={(e) => setPostal(e.target.value)} data-testid="org-billing-postal" className={inputCls} />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="ob-country">{t('orgBillingSettings.address.country')}</label>
            <input id="ob-country" type="text" maxLength={2} value={country} onChange={(e) => setCountry(e.target.value.toUpperCase())} data-testid="org-billing-country" className={`${inputCls} uppercase`} />
          </div>
        </div>
      </section>
      </PermissionFieldset>

      {paymentSettings.view && paymentSettings.reminders && <div data-testid="autopay-org-fee-settings-page">
        <OrgPaymentsSettingsSection view={paymentSettings.view} setValues={paymentSettings.setValues}
          reminders={paymentSettings.reminders} setReminders={paymentSettings.setReminders}
          disabled={saving || paymentSettings.saving || !canManageAutopay} saving={saving || paymentSettings.saving} />
        {paymentSettings.view.autopayEnabled && canManageAutopay && <OrgAutopayCard orgId={orgId} />}
      </div>}
      {paymentSettings.error && !paymentSettings.loading && !mayReadPayments && (
        <p role="note" className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-billing-payments-denied">
          {t('reminders.title')} · {t('autopay.title')}: {t('common:shared.accessDenied.message')}
        </p>
      )}
      {paymentSettings.error && !paymentSettings.loading && mayReadPayments && (
        <div role="alert" className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-billing-payments-error">
          {t('orgBillingSettings.paymentsError')}{' '}
          <button type="button" onClick={() => void paymentSettings.load()} data-testid="org-billing-payments-retry" className="underline hover:text-foreground">
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {paymentSettings.stepUpPrompt}

      <div className="flex justify-end">
        <button
          type="button" onClick={() => void save()} disabled={!(mayChange || (canManageAutopay && paymentSettings.changed)) || saving || termsDaysInvalid || paymentSettingsBlockSave}
          data-testid="org-billing-save"
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          {saving ? t('common:states.saving') : t('orgBillingSettings.saveButton')}
        </button>
      </div>
      {discardDialog}
    </div>
  );
}
