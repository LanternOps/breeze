import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import {
  formatMargin, getBundleEconomics, getCatalogItem, marginTone,
  type BundleComponentRow, type BundleEconomics, type CatalogItemDetail,
} from '../../lib/api/catalog';
import { formatMoney } from '../billing/shared/format';
import { readBody, useRead } from '../shared/states';

interface Contents { components: BundleComponentRow[]; economics: BundleEconomics | null }

async function readContents(itemId: string, currency: string | null): Promise<Contents> {
  // The economics are in the partner currency; the server takes it when none is given.
  const [detailRes, economicsRes] = await Promise.all([getCatalogItem(itemId), getBundleEconomics(itemId, { currencyCode: currency ?? undefined })]);
  if (detailRes.status === 401 || economicsRes.status === 401) {
    void navigateTo(loginPathWithNext(), { replace: true });
    throw null;
  }
  // A failed component list must not read as an empty bundle. The economics are optional.
  const detail = (await readBody<{ data?: CatalogItemDetail }>(detailRes)).data;
  const economics = economicsRes.ok ? ((await economicsRes.json().catch(() => null)) as { data?: BundleEconomics } | null)?.data ?? null : null;
  return { components: detail?.components ?? [], economics };
}

export interface CatalogBundleContentsProps {
  itemId: string;
  currency: string | null;
  /** A new number reads the contents again: the catalog has changed. */
  refreshToken: number;
  /** The name of an item on the page, for an answer that gives none. */
  nameOf: (itemId: string) => string | undefined;
}

function Contents({ itemId, currency, refreshToken, nameOf }: CatalogBundleContentsProps) {
  const { t } = useTranslation('settings');
  const read = useRead(JSON.stringify([itemId, currency, refreshToken]), () => readContents(itemId, currency));
  if (read.error) {
    return (
      <p className="text-xs text-destructive">
        {t('catalogItemsTab.couldnRsquoTLoadComponents')}{' '}
        <button type="button" onClick={read.reload} className="underline hover:text-foreground" data-testid={`catalog-bundle-retry-${itemId}`}>{t('catalogItemsTab.retry')}</button>
      </p>
    );
  }
  if (!read.data) return <p className="text-xs text-muted-foreground">{t('catalogItemsTab.loadingComponents')}</p>;
  const { components, economics } = read.data;
  if (components.length === 0) return <p className="text-xs text-muted-foreground">{t('catalogItemsTab.thisBundleHasNoComponentsYet')}</p>;
  return (
    <>
      <ul className="space-y-1">
        {components.map((c) => (
          <li key={c.id} className="flex items-center gap-2 text-xs">
            <span className="tabular-nums text-muted-foreground">{Number(c.quantity)}×</span>
            <span>{c.componentName ?? nameOf(c.componentItemId) ?? t('catalogItemsTab.unknownItem')}</span>
            {c.showOnInvoice && (
              <span className="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {t('catalogItemsTab.onInvoice')}</span>
            )}
          </li>
        ))}
      </ul>
      {economics && (
        <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 border-t pt-2 text-xs text-muted-foreground" data-testid={`catalog-bundle-economics-${itemId}`}>
          {!economics.priceBookComplete ? (
            // A component (or the bundle) has no price in this
            // currency — totals are withheld, never partially summed.
            <span>{t('catalogItemsTab.incompletePriceBook')} ({economics.currencyCode})</span>
          ) : (economics.missingCostComponentIds?.length ?? 0) > 0 ? (
            // A component has no cost: the margin is UNKNOWN,
            // never computed as if that cost were 0 (#9223). `?.`
            // tolerates a pre-#9223 API during a deploy skew.
            <span>{t('catalogItemsTab.marginUnknownMissingCost', { count: economics.missingCostComponentIds?.length ?? 0 })}</span>
          ) : !economics.marginAvailable ? (
            <span>{t('catalogItemsTab.marginUnavailable')} ({economics.currencyCode})</span>
          ) : (
            <>
              <span>{t('catalogItemsTab.componentCost')}<span className="tabular-nums text-foreground">{formatMoney(economics.totalCost, economics.currencyCode)}</span></span>
              <span>{t('catalogItemsTab.bundleMargin')}<span className={`tabular-nums ${marginTone(economics.marginPct)}`}>{formatMoney(economics.margin, economics.currencyCode)} ({formatMargin(economics.marginPct)})</span></span>
            </>
          )}
        </div>
      )}
    </>
  );
}

/** What a bundle is made of, opened under its name: the list keeps one row for each item. */
export default function CatalogBundleContents({ itemName, ...contents }: CatalogBundleContentsProps & { itemName: string }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1 font-normal" onClick={(event) => event.stopPropagation()}>
      <button
        type="button"
        data-print="keep"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={`${open ? t('catalogItemsTab.collapseBundle') : t('catalogItemsTab.expandBundle')}: ${itemName}`}
        className="inline-flex min-h-6 items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground"
        data-testid={`catalog-bundle-toggle-${contents.itemId}`}
      >
        <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
        {t('catalogItemsTab.bundle')}
      </button>
      {open && (
        <div className="mt-1 border-l pl-3" data-testid={`catalog-bundle-detail-${contents.itemId}`}>
          <Contents {...contents} />
        </div>
      )}
    </div>
  );
}
