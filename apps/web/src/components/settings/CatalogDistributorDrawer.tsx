import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useState } from 'react';
import { runAction, handleActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { ecExpressImport, type EcProduct } from '../../lib/api/distributors';
import type { CatalogItem } from '../../lib/api/catalog';
import DistributorLookup from '../billing/quotes/DistributorLookup';
import CatalogImportDialog from './CatalogImportDialog';
import { feedCurrencyCode } from './marginMath';
import { usePartnerCurrency } from '../../lib/usePartnerCurrency';
import { usePartnerDefaultMarkup } from '../../lib/usePartnerDefaultMarkup';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

interface Props {
  open: boolean;
  onClose: () => void;
  /** Called after a successful import with the new catalog item, so the host can
   *  reload its list and/or pre-fill a line from the imported item. */
  onImported: (item: CatalogItem) => void;
}

/**
 * Modal that brings the quote editor's TD SYNNEX EC Express lookup into the
 * catalog itself, so distributor items can be added to the catalog directly
 * (the import endpoint already existed; only the catalog entry point was
 * missing). Imports run the same best-effort AI enrichment as the quote flow
 * (aiCleanup), so the saved item gets a clean, readable name + a real,
 * web-sourced technical description rather than the raw distributor title.
 */
export default function CatalogDistributorDrawer({ open, onClose, onImported }: Props) {
  const { t } = useTranslation('settings');
  const [busy, setBusy] = useState(false);
  // The sell price typed in the lookup is posted as a bare `unitPrice`, which
  // the API stores as the PARTNER-currency price-book row — so the lookup's
  // currency gate must be the partner currency (#3775 review #3). No 'USD'
  // fallback: while it is unresolved the lookup is not rendered at all.
  const { currency: partnerCurrency, failed: partnerCurrencyFailed, retry: retryPartnerCurrency } = usePartnerCurrency(open, 'catalog');
  const { markupPct, failed: markupFailed } = usePartnerDefaultMarkup(open);

  const importAdd = useCallback((product: EcProduct, sellPrice: number) => {
    void (async () => {
      setBusy(true);
      try {
        const saved = await runAction<CatalogItem>({
          request: () => ecExpressImport({
            // Trimmed uppercase ISO or explicit null — never coerced to USD.
            product: { ...product, currency: feedCurrencyCode(product.currency) },
            item: {
              name: product.name,
              sku: product.synnexSku || product.mfgPartNo || null,
              description: product.description ?? null,
              unitPrice: sellPrice,
              costBasis: product.cost != null && Number.isFinite(product.cost) ? Number(product.cost.toFixed(2)) : null,
            },
            // Tidy the raw distributor title into a readable name + description
            // server-side (best-effort; falls back to the raw values).
            aiCleanup: true,
          }),
          errorFallback: t('catalogDistributorDrawer.couldNotImportTheDistributorItem'),
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => (d as { data: CatalogItem }).data,
        });
        // We always request aiCleanup; if the server couldn't run it (budget,
        // rate limit, timeout) it stores aiEnriched:false and keeps the raw
        // title — tell the user rather than imply the AI tidied it.
        const aiEnriched = (saved as { attributes?: { distributor?: { aiEnriched?: boolean } } })
          .attributes?.distributor?.aiEnriched === true;
        showToast(aiEnriched
          ? { message: t('catalogDistributorDrawer.imported', { name: saved.name }), type: 'success' }
          : { message: t('catalogDistributorDrawer.importedWithoutCleanup', { name: saved.name }), type: 'warning' });
        onImported(saved);
        onClose();
      } catch (err) {
        handleActionError(err, t('catalogDistributorDrawer.couldNotImportTheDistributorItem'));
      } finally {
        setBusy(false);
      }
    })();
  }, [onImported, onClose, t]);

  if (!open) return null;

  return (
    <CatalogImportDialog
      title={t('catalogDistributorDrawer.importFromTDSYNNEX')}
      description={t('catalogDistributorDrawer.searchECExpressBySKUOrMfgPartSetYourSellPriceAndAddItToT')}
      busy={busy}
      onClose={onClose}
      testId="catalog-distributor"
    >
      {partnerCurrency == null ? (
        partnerCurrencyFailed ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" data-testid="catalog-distributor-currency-error">
            {t('catalogItemEditorDrawer.partnerCurrencyUnavailable')}{' '}
            <button type="button" onClick={retryPartnerCurrency} className="underline hover:text-foreground">{t('catalogItemEditorDrawer.retry')}</button>
          </p>
        ) : (
          <p className="py-2 text-center text-xs text-muted-foreground" data-testid="catalog-distributor-currency-loading">
            {t('catalogItemEditorDrawer.loadingPartnerCurrency')}</p>
        )
      ) : (
        <>
          {markupFailed && (
            <p className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs" data-testid="catalog-distributor-markup-error">
              {t('catalogDistributorDrawer.markupNotRead')}</p>
          )}
          <DistributorLookup blockId="catalog-import" busy={busy} currencyCode={partnerCurrency} defaultMarkupPct={markupPct} onImportAdd={importAdd} />
        </>
      )}
    </CatalogImportDialog>
  );
}
