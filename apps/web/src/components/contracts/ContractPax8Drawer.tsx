import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, AuthSessionExpiredError } from '../../stores/auth';
import { Dialog } from '../shared/Dialog';
import LinkSubscriptionPicker from '../integrations/LinkSubscriptionPicker';
import ReadFailed from '../shared/ReadFailed';
import { formatNumber } from '@/lib/i18n/format';
import '@/lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

const PAGE_SIZE = 100;

interface Pax8Subscription {
  id: string;
  orgId: string | null;
  productName: string | null;
  vendorName: string | null;
  quantity: number | null;
  unitPrice: string | null;
  currencyCode: string | null;
  contractLineId: string | null;
}

/** Format the Pax8 sell price for the pick list so the numeric value shown is the
 *  same 2-decimal value the link form prefills (see toPriceInput in
 *  LinkSubscriptionPicker), wrapped with the currency for display. Omitted
 *  entirely for missing, zero, or unparseable prices. */
function sellPriceLabel(
  unitPrice: string | null,
  currencyCode: string | null,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  if (unitPrice == null) return null;
  const n = Number.parseFloat(unitPrice);
  if (!Number.isFinite(n) || n <= 0) return null;
  return t('contracts.contractPax8Drawer.priceEach', {
    currency: currencyCode ?? 'USD',
    price: formatNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  });
}

interface Props {
  open: boolean;
  /** The contract's organization — scopes which Pax8 subscriptions are offered. */
  orgId: string;
  integrationId: string;
  onClose: () => void;
  /** Called after a subscription is linked so the host reloads the contract. */
  onLinked: () => void;
}

/**
 * Contract-first Pax8 linking: lists the org's synced Pax8 subscriptions and,
 * on selection, hands off to the shared LinkSubscriptionPicker (which owns the
 * create-line + link + MFA flow). This surfaces Pax8 inside the contract editor
 * instead of only the Integrations panel; the link plumbing is unchanged.
 */
export default function ContractPax8Drawer({ open, orgId, integrationId, onClose, onLinked }: Props) {
  const { t } = useTranslation('billing');
  // Effects use the stable translator so a locale change does not re-run them
  // (#3632); JSX keeps the plain `t` so rendered text still re-translates.
  const stableT = useStableT(t);
  const [subs, setSubs] = useState<Pax8Subscription[] | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [moreFailed, setMoreFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [picked, setPicked] = useState<Pax8Subscription | null>(null);
  // An answer for another opening of the dialog, or another organization, is dropped.
  const session = useRef(0);

  const readPage = useCallback(async (n: number) => {
    const mine = session.current;
    const current = () => mine === session.current;
    const fail = () => {
      if (!current()) return;
      if (n > 1) { setMoreFailed(true); return; }
      setError(stableT('contracts.contractPax8Drawer.errors.loadSubscriptions'));
      setSubs([]);
    };
    if (n > 1) { setLoadingMore(true); setMoreFailed(false); }
    try {
      const res = await fetchWithAuth(`/pax8/subscriptions?orgId=${encodeURIComponent(orgId)}&limit=${PAGE_SIZE}&page=${n}`);
      if (!res.ok) { fail(); return; }
      const body = (await res.json().catch(() => null)) as { data?: Pax8Subscription[]; pagination?: { total?: number } } | null;
      if (!current()) return;
      if (!Array.isArray(body?.data)) { fail(); return; }
      const rows = body.data;
      // A sync between two pages can move a row onto the next one: keep it once.
      setSubs((prev) => (n === 1 || !prev ? rows : [...prev, ...rows.filter((r) => !prev.some((p) => p.id === r.id))]));
      // An empty page ends the list, whatever the count says.
      setTotal(rows.length === 0 ? null : body.pagination?.total ?? null);
      setPage(n);
    } catch (err) {
      // A thrown fetch (network failure) must fail loud, not strand the drawer on
      // "Loading subscriptions…" forever. Auth expiry self-redirects, so skip it.
      if (err instanceof AuthSessionExpiredError) return;
      fail();
    } finally {
      if (n > 1 && current()) setLoadingMore(false);
    }
  }, [orgId, stableT]);

  useEffect(() => {
    session.current += 1;
    setSubs(null); setTotal(null); setPage(1); setError(null); setMoreFailed(false); setLoadingMore(false); setPicked(null);
    if (open) void readPage(1);
    return () => { session.current += 1; };
  }, [open, readPage]);
  const hasMore = subs !== null && total !== null && subs.length < total;

  const onDone = useCallback(() => { onLinked(); onClose(); }, [onLinked, onClose]);

  // Shared Dialog supplies role="dialog" + aria-modal, the focus trap, focus-in
  // on open, Escape, overlay-click, and scroll lock. `alignTop` keeps the tall,
  // scrollable drawer feel this modal had before.
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('contracts.contractPax8Drawer.title')}
      labelledBy="contract-pax8-title"
      maxWidth="xl"
      alignTop
      className="overflow-hidden"
    >
      <div data-testid="contract-pax8-modal">
        <div className="flex items-center justify-between border-b px-5 py-4">
          <div>
            <h2 id="contract-pax8-title" className="text-base font-semibold">{t('contracts.contractPax8Drawer.title')}</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {picked ? t('contracts.contractPax8Drawer.subtitlePicked') : t('contracts.contractPax8Drawer.subtitleChoose')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={t('common:actions.close')}
            data-testid="contract-pax8-close"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6 6 18M6 6l12 12" strokeLinecap="round" /></svg>
          </button>
        </div>

        <div className="p-5">
          {picked ? (
            <LinkSubscriptionPicker
              key={picked.id}
              integrationId={integrationId}
              subscription={{ id: picked.id, orgId: picked.orgId ?? orgId, productName: picked.productName, quantity: picked.quantity, unitPrice: picked.unitPrice }}
              onDone={onDone}
              onCancel={() => setPicked(null)}
            />
          ) : error ? (
            <p className="text-sm text-destructive" data-testid="contract-pax8-error">{error}</p>
          ) : subs === null ? (
            <p className="text-sm text-muted-foreground">{t('contracts.contractPax8Drawer.loadingSubscriptions')}</p>
          ) : subs.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="contract-pax8-empty">
              {t('contracts.contractPax8Drawer.empty')}
            </p>
          ) : (
            <>
            <ul className="divide-y rounded-md border" data-testid="contract-pax8-list">
              {subs.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{s.productName ?? t('contracts.contractPax8Drawer.subscriptionFallback')}</div>
                    <div className="truncate text-xs text-muted-foreground" data-testid={`contract-pax8-meta-${s.id}`}>
                      {[
                        s.vendorName,
                        s.quantity != null ? t('contracts.contractPax8Drawer.quantity', { quantity: s.quantity }) : null,
                        sellPriceLabel(s.unitPrice, s.currencyCode, t),
                        s.contractLineId ? t('contracts.contractPax8Drawer.alreadyLinked') : null,
                      ].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPicked(s)}
                    className="inline-flex h-8 shrink-0 items-center rounded-md border px-3 text-xs font-medium hover:bg-muted"
                    data-testid={`contract-pax8-pick-${s.id}`}
                  >
                    {s.contractLineId ? t('contracts.contractPax8Drawer.relink') : t('contracts.contractPax8Drawer.link')}
                  </button>
                </li>
              ))}
            </ul>
            {hasMore && (
              <div className="mt-3 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs text-muted-foreground" data-testid="contract-pax8-shown">
                    {t('invoiceDetail.devices.showing', { shown: formatNumber(subs.length), total: formatNumber(total) })}
                  </p>
                  <button
                    type="button"
                    onClick={() => void readPage(page + 1)}
                    disabled={loadingMore}
                    className="inline-flex h-8 shrink-0 items-center rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
                    data-testid="contract-pax8-more"
                  >
                    {t('contracts.hourBlock.history.loadMore')}
                  </button>
                </div>
                {moreFailed && (
                  <ReadFailed
                    message={t('contracts.contractPax8Drawer.errors.loadMore')}
                    onRetry={() => readPage(page + 1)}
                    testId="contract-pax8-more-error"
                  />
                )}
              </div>
            )}
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
