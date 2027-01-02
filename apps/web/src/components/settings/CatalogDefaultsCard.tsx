import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import PermissionFieldset, { useMayChange } from './PermissionFieldset';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';
import { runAction, handleActionError } from '../../lib/runAction';
import { useUnsavedForm } from './unsavedForms';

interface PartnerCatalogDefaults {
  currencyCode: string; invoiceNumberPrefix: string; invoiceTermsDays: number;
  defaultMarkupPercent: string | null; autoTaxHardware: boolean; catalogAiStyle: string | null;
}

/**
 * Moved off Billing settings (M4): these three fields only ever pre-fill catalog
 * import (TD SYNNEX/EC Express) and the quote editor's "Auto-fill from web" —
 * verified, they never enter resolvePrice. Same PATCH endpoint as Billing
 * settings; the three base fields it requires ride along unedited.
 */
export default function CatalogDefaultsCard() {
  const { t } = useTranslation(['settings', 'billing']);
  const mayChange = useMayChange('invoices', 'write', { partnerWide: true });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // 403: these defaults are not this person's to read or change, so no card and no Retry.
  const [denied, setDenied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [base, setBase] = useState<{ currencyCode: string; invoiceNumberPrefix: string; invoiceTermsDays: number } | null>(null);
  const [markupPercent, setMarkupPercent] = useState('');
  const [autoTaxHardware, setAutoTaxHardware] = useState(true);
  const [aiStyle, setAiStyle] = useState('');
  const [saved, setSaved] = useState({ markup: '', autoTax: true, aiStyle: '' });
  useUnsavedForm(base !== null
    && (markupPercent.trim() !== saved.markup || autoTaxHardware !== saved.autoTax || aiStyle.trim() !== saved.aiStyle));

  // Counts the reads and the saves, so that a late answer is dropped.
  const readSeq = useRef(0);

  /** With `sent`, the form stays as it is: what was saved is read again, and a field typed in since then keeps its text. */
  const load = useCallback(async (sent?: { markup: string; autoTax: boolean; aiStyle: string }) => {
    const seq = ++readSeq.current;
    if (!sent) setLoading(true);
    try {
      const res = await fetchWithAuth('/orgs/partners/me');
      if (seq !== readSeq.current) return;
      if (res.status === 403) {
        setDenied(true);
        return;
      }
      if (!res.ok) throw new Error('load failed');
      const p = (await res.json()) as PartnerCatalogDefaults;
      if (seq !== readSeq.current) return;
      setLoadError(false);
      setBase({ currencyCode: p.currencyCode, invoiceNumberPrefix: p.invoiceNumberPrefix, invoiceTermsDays: p.invoiceTermsDays });
      const markup = p.defaultMarkupPercent != null ? String(Number(p.defaultMarkupPercent)) : '';
      const autoTax = p.autoTaxHardware ?? true;
      const style = p.catalogAiStyle ?? '';
      setMarkupPercent((shown) => (!sent || shown === sent.markup ? markup : shown));
      setAutoTaxHardware((shown) => (!sent || shown === sent.autoTax ? autoTax : shown));
      setAiStyle((shown) => (!sent || shown === sent.aiStyle ? style : shown));
      setSaved({ markup, autoTax, aiStyle: style.trim() });
    } catch {
      // What was sent is on screen and saved: no error takes its place.
      if (!sent && seq === readSeq.current) setLoadError(true);
    } finally {
      if (!sent) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = useCallback(async () => {
    if (saving || !base) return;
    readSeq.current += 1;
    setSaving(true);
    const sent = { markup: markupPercent, autoTax: autoTaxHardware, aiStyle };
    try {
      const trimmed = markupPercent.trim();
      await runAction({
        request: () => fetchWithAuth('/partner/billing-settings', {
          method: 'PATCH',
          body: JSON.stringify({
            currencyCode: base.currencyCode,
            invoiceNumberPrefix: base.invoiceNumberPrefix,
            invoiceTermsDays: base.invoiceTermsDays,
            defaultMarkupPercent: trimmed === '' ? null : Number(trimmed),
            autoTaxHardware,
            catalogAiStyle: aiStyle.trim() === '' ? null : aiStyle.trim(),
          }),
        }),
        errorFallback: t('catalogDefaultsCard.saveError'),
        successMessage: t('catalogDefaultsCard.saveSuccess'),
      });
      setSaved({ markup: trimmed, autoTax: autoTaxHardware, aiStyle: aiStyle.trim() });
      void load(sent);
    } catch (err) {
      handleActionError(err, t('catalogDefaultsCard.saveError'));
    } finally {
      setSaving(false);
    }
  }, [saving, base, markupPercent, autoTaxHardware, aiStyle, load, t]);

  if (denied) return null;
  // The first read failed and is tried again: Retry keeps its place meanwhile.
  const retryable = loadError && base === null;

  return (
    <StateRegion label={t('catalogDefaultsCard.title')}>
    {retryable ? (
      <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="catalog-defaults-load-error">
        <ReadFailed message={t('catalogDefaultsCard.loadError')} onRetry={() => load()} />
      </div>
    ) : loading ? <p className="text-sm text-muted-foreground" data-state-loading="">{t('catalogDefaultsCard.loading')}</p> : (
    <section className="rounded-lg border bg-card p-6 shadow-xs" data-testid="catalog-defaults-card">
      <h2 className="text-lg font-semibold">{t('catalogDefaultsCard.title')}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{t('catalogDefaultsCard.description')}</p>
      <PermissionFieldset allowed={mayChange} className="mt-4">
      <div>
        <label className="block text-sm font-medium" htmlFor="cd-markup">{t('billing:partnerBillingSettings.defaults.defaultMarkup')}</label>
        <input
          id="cd-markup" type="number" min={0} max={9999.99} step="0.01" value={markupPercent}
          onChange={(e) => setMarkupPercent(e.target.value)} placeholder={t('common:labels.none')}
          data-testid="catalog-defaults-markup"
          className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm sm:w-64"
        />
        <p className="mt-1 text-xs text-muted-foreground">{t('billing:partnerBillingSettings.defaults.markupHelp')}</p>
      </div>
      <div className="mt-4">
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox" checked={autoTaxHardware} onChange={(e) => setAutoTaxHardware(e.target.checked)}
            data-testid="catalog-defaults-auto-tax-hardware" className="h-4 w-4 rounded border"
          />
          <span className="text-sm font-medium">{t('billing:partnerBillingSettings.defaults.autoTaxHardware')}</span>
        </label>
        <p className="mt-1 text-xs text-muted-foreground">{t('billing:partnerBillingSettings.defaults.autoTaxHardwareHelp')}</p>
      </div>
      <div className="mt-4">
        <label className="text-sm font-medium" htmlFor="cd-ai-style">{t('billing:partnerBillingSettings.defaults.aiStyle')}</label>
        <textarea
          id="cd-ai-style" rows={4} value={aiStyle} maxLength={2000}
          onChange={(e) => setAiStyle(e.target.value)}
          placeholder={t('billing:partnerBillingSettings.defaults.aiStylePlaceholder')}
          data-testid="catalog-defaults-ai-style"
          className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
        />
        <p className="mt-1 text-xs text-muted-foreground">{t('billing:partnerBillingSettings.defaults.aiStyleHelp')}</p>
      </div>
      <div className="mt-4 flex justify-end">
        <button
          type="button" onClick={() => void save()} aria-disabled={saving || undefined}
          data-testid="catalog-defaults-save"
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {saving ? t('common:states.saving') : t('catalogDefaultsCard.saveButton')}
        </button>
      </div>
      </PermissionFieldset>
    </section>
    )}
    </StateRegion>
  );
}
