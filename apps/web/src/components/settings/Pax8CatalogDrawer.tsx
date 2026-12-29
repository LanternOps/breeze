import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useState } from 'react';
import { runAction, handleActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { pax8Import, type Pax8Product, type Pax8PriceOption } from '../../lib/api/distributors';
import type { CatalogItem } from '../../lib/api/catalog';
import Pax8ProductLookup from '../billing/quotes/Pax8ProductLookup';
import CatalogImportDialog from './CatalogImportDialog';
import { feedCurrencyCode } from './marginMath';
import { usePartnerCurrency } from '../../lib/usePartnerCurrency';
import { usePartnerDefaultMarkup } from '../../lib/usePartnerDefaultMarkup';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

interface Props {
  open: boolean;
  onClose: () => void;
  onImported: (item: CatalogItem) => void;
}

export default function Pax8CatalogDrawer({ open, onClose, onImported }: Props) {
  const { t } = useTranslation('settings');
  const [busy, setBusy] = useState(false);
  const [taxable, setTaxable] = useState(true);
  // The sell price typed in the lookup is posted as a bare `unitPrice`, which
  // the API stores as the PARTNER-currency price-book row — so the lookup's
  // currency gate must be the partner currency (#3775 review #3). No 'USD'
  // fallback: while it is unresolved the lookup is not rendered at all.
  const { currency: partnerCurrency, failed: partnerCurrencyFailed, retry: retryPartnerCurrency } = usePartnerCurrency(open, 'catalog');
  const { markupPct, failed: markupFailed } = usePartnerDefaultMarkup(open);

  useEffect(() => { if (open) setTaxable(true); }, [open]);

  const importAdd = useCallback((product: Pax8Product, term: Pax8PriceOption, sellPrice: number) => {
    void (async () => {
      setBusy(true);
      try {
        const saved = await runAction<CatalogItem>({
          request: () => pax8Import({
            product: {
              source: 'pax8',
              pax8ProductId: product.pax8ProductId,
              name: product.name,
              vendorName: product.vendorName,
              vendorSku: product.vendorSku,
              commitmentTerm: term.commitmentTerm,
              billingTerm: term.billingTerm,
              partnerBuyRate: term.partnerBuyRate,
              // Trimmed uppercase ISO or explicit null — never coerced to USD.
              currency: feedCurrencyCode(term.currencyCode),
              raw: product.raw,
            },
            item: {
              name: product.name.slice(0, 255),
              sku: product.vendorSku,
              description: product.shortDescription,
              unitPrice: sellPrice,
              costBasis: term.partnerBuyRate != null ? Number(term.partnerBuyRate) : null,
              taxable,
            },
            // Web-enrich the raw vendor listing into a clean name + technical
            // description on import (best-effort; falls back to raw on failure).
            aiCleanup: true,
          }),
          errorFallback: t('pax8CatalogDrawer.couldNotImportThePax8Product'),
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => (d as { data: CatalogItem }).data,
        });
        // aiCleanup is always requested; if the server couldn't run it it stores
        // pax8.aiEnriched:false and keeps the raw vendor name — surface that.
        const aiEnriched = (saved as { attributes?: { pax8?: { aiEnriched?: boolean } } })
          .attributes?.pax8?.aiEnriched === true;
        // #3775 review #3: re-importing a SKU already in the catalog no longer
        // overwrites a price-book row the partner may have hand-adjusted. Say
        // which currencies were left alone — a plain "Imported" would read as
        // "your sell price is now the Pax8 rate", which is exactly wrong.
        const preserved = (saved as { pricingApplied?: { preserved?: string[] } }).pricingApplied?.preserved ?? [];
        showToast(
          preserved.length > 0
            ? { message: t('pax8CatalogDrawer.importedPricePreserved', { name: saved.name, currencies: preserved.join(', ') }), type: 'warning' }
            : aiEnriched
              ? { message: t('pax8CatalogDrawer.imported', { name: saved.name }), type: 'success' }
              : { message: t('pax8CatalogDrawer.importedWithoutCleanup', { name: saved.name }), type: 'warning' }
        );
        onImported(saved);
        onClose();
      } catch (err) {
        handleActionError(err, t('pax8CatalogDrawer.couldNotImportThePax8Product'));
      } finally {
        setBusy(false);
      }
    })();
  }, [onImported, onClose, taxable, t]);

  if (!open) return null;

  return (
    <CatalogImportDialog
      title={t('pax8CatalogDrawer.importFromPax8')}
      description={t('pax8CatalogDrawer.searchThePax8CatalogPickATermSetYourSellPriceAndAddItToT')}
      busy={busy}
      onClose={onClose}
      testId="pax8-catalog"
    >
      {partnerCurrency == null ? (
        partnerCurrencyFailed ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" data-testid="pax8-catalog-currency-error">
            {t('catalogItemEditorDrawer.partnerCurrencyUnavailable')}{' '}
            <button type="button" onClick={retryPartnerCurrency} className="underline hover:text-foreground">{t('catalogItemEditorDrawer.retry')}</button>
          </p>
        ) : (
          <p className="py-2 text-center text-xs text-muted-foreground" data-testid="pax8-catalog-currency-loading">
            {t('catalogItemEditorDrawer.loadingPartnerCurrency')}</p>
        )
      ) : (
        <>
          {markupFailed && (
            <p className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs" data-testid="pax8-catalog-markup-error">
              {t('catalogDistributorDrawer.markupNotRead')}</p>
          )}
          <label className="mb-3 flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={taxable}
              onChange={(e) => setTaxable(e.target.checked)}
              disabled={busy}
              aria-labelledby="pax8-catalog-taxable-label"
              aria-describedby="pax8-catalog-taxable-hint"
              className="mt-0.5 h-4 w-4"
              data-testid="pax8-catalog-taxable"
            />
            <span>
              <span id="pax8-catalog-taxable-label" className="font-medium">{t('catalogItemEditorDrawer.taxable')}</span>
              <span id="pax8-catalog-taxable-hint" className="block text-xs text-muted-foreground">
                {t('pax8CatalogDrawer.taxableHint', { setting: t('billing:partnerBillingSettings.defaults.autoTaxHardware') })}
              </span>
            </span>
          </label>
          <Pax8ProductLookup blockId="pax8-catalog" busy={busy} currencyCode={partnerCurrency} defaultMarkupPct={markupPct} onImportAdd={importAdd} />
        </>
      )}
    </CatalogImportDialog>
  );
}
