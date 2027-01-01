import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { EntityLink } from '../shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { StatusPill } from '../billing/shared/StatusPill';
import { formatDate, formatMoney } from '../billing/invoiceTypes';
import {
  CONTRACT_STATUS_ROLES,
  listContractCurrencyMismatches,
  type BlockingDraftInvoice,
  type ContractCurrencyMismatch,
  type ContractCurrencyMismatchReport,
} from '../../lib/api/contracts';
import { InvoiceNameLink } from './contractLinks';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

const PAGE_SIZE = 50;

/** The drafts behind the number. The server names the newest ones, and none to a person who may not read invoices. */
function BlockingDrafts({ drafts, count }: { drafts: BlockingDraftInvoice[]; count: number }) {
  const { t } = useTranslation('billing');
  if (drafts.length === 0) return null;
  return (
    <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
      {drafts.map((draft) => (
        <li key={draft.id} className="flex flex-wrap gap-x-2">
          <InvoiceNameLink id={draft.id} number={draft.invoiceNumber} status="draft" />
          <span>{draft.issueDate ? formatDate(draft.issueDate) : t('contracts.currency.blockerRow.createdOn', { date: formatDate(draft.createdAt) })}</span>
          <span className="tabular-nums">{formatMoney(draft.total, draft.currencyCode)}</span>
        </li>
      ))}
      {count > drafts.length && <li>{t('contracts.currencyMismatches.blockingDraftsMore', { count: count - drafts.length })}</li>}
    </ul>
  );
}

/**
 * Contract-vs-org currency mismatch report (multi-currency wave 6, #3778,
 * Task 15) — the operator's inventory of contracts still stamped in a currency
 * their organization no longer bills in.
 *
 * READ-ONLY BY DESIGN. There is no bulk restamp and no bulk fix here: the
 * owner-fixed decisions forbid bulk restamping history, so each row is acted on
 * individually from the contract's own detail page, where the server re-checks
 * eligibility under the contract's row lock. The row link therefore points at
 * the contract detail route (which exists today); the in-page currency action
 * itself is Task 16. Nothing here ever links to a route that could 404.
 *
 * `activeChangeEligible` is the server's verdict from the SAME helper the
 * mutation gates on — the UI never re-derives it, so the two can't disagree.
 */
export default function CurrencyMismatchesTab() {
  const { t } = useTranslation('billing');

  const [items, setItems] = useState<ContractCurrencyMismatch[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  // Which read failed: the report itself, or a later page under the rows already read.
  const [failed, setFailed] = useState<'report' | 'page' | null>(null);

  const fetchPage = useCallback(async (cursor?: string): Promise<ContractCurrencyMismatchReport | null> => {
    const res = await listContractCurrencyMismatches({ limit: PAGE_SIZE, cursor });
    if (res.status === 401) { UNAUTHORIZED(); return null; }
    if (!res.ok) throw new Error(`currency mismatch report: ${res.status}`);
    const body = (await res.json().catch(() => null)) as { data?: ContractCurrencyMismatchReport } | null;
    if (!Array.isArray(body?.data?.items)) throw new Error('malformed currency mismatch report');
    return body.data;
  }, []);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setFailed(null);
      const data = await fetchPage();
      if (!data) return;
      setItems(data.items);
      setNextCursor(data.nextCursor);
    } catch {
      setFailed('report');
    } finally {
      setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => { void load(); }, [load]);

  const loadMore = async () => {
    if (!nextCursor) return;
    try {
      setLoadingMore(true);
      setFailed(null);
      const data = await fetchPage(nextCursor);
      if (!data) return;
      setItems((prev) => [...prev, ...data.items]);
      setNextCursor(data.nextCursor);
    } catch {
      setFailed('page');
    } finally {
      setLoadingMore(false);
    }
  };

  const eligibilityLabel = (row: ContractCurrencyMismatch) => {
    if (row.activeChangeEligible) return t('contracts.currencyMismatches.eligible');
    return t(/* i18n-dynamic */ `contracts.currencyMismatches.reason.${row.ineligibleReason ?? 'STATUS_NOT_ACTIVE'}`);
  };

  return (
    <div className="space-y-4" data-testid="currency-mismatches-tab">
      <PageHeader title={t('contracts.currencyMismatches.title')} description={t('contracts.currencyMismatches.description')} />

      <StateRegion label={t('contracts.currencyMismatches.title')} className="space-y-4">
      {loading ? (
        <LoadingState layout="rows" columns={6} label={t('contracts.currencyMismatches.loading')} testId="currency-mismatches-loading" />
      ) : failed === 'report' ? (
        <ErrorState testId="currency-mismatches-error" title={t('contracts.currencyMismatches.loadError')} onRetry={() => void load()} />
      ) : items.length === 0 ? (
        <div className="rounded-md border border-dashed px-4 py-10 text-center" data-testid="currency-mismatches-empty">
          <p className="text-sm font-medium">{t('contracts.currencyMismatches.emptyTitle')}</p>
          <p className="text-sm text-muted-foreground">{t('contracts.currencyMismatches.emptyBody')}</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('contracts.currencyMismatches.columns.contract')}</th>
                <th className="px-3 py-2">{t('contracts.currencyMismatches.columns.organization')}</th>
                <th className="px-3 py-2">{t('contracts.currencyMismatches.columns.status')}</th>
                <th className="px-3 py-2">{t('contracts.currencyMismatches.columns.currencies')}</th>
                <th className="px-3 py-2">{t('contracts.currencyMismatches.columns.nextBilling')}</th>
                <th className="px-3 py-2">{t('contracts.currencyMismatches.columns.eligibility')}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.contractId} className="border-t align-top" data-testid={`currency-mismatch-row-${row.contractId}`}>
                  <td className="px-3 py-3 font-medium">
                    <EntityLink kind="contract" id={row.contractId} name={row.contractName} testId={`currency-mismatch-link-${row.contractId}`} />
                  </td>
                  <td className="px-3 py-3"><EntityLink kind="org" id={row.orgId} name={row.orgName} tone="muted" /></td>
                  <td className="px-3 py-3">
                    <StatusPill
                      role={CONTRACT_STATUS_ROLES[row.status].role}
                      label={t(/* i18n-dynamic */ `contracts.shared.status.${row.status}`)}
                      className={CONTRACT_STATUS_ROLES[row.status].className}
                      testId={`currency-mismatch-status-${row.contractId}`}
                    />
                  </td>
                  <td className="px-3 py-3 tabular-nums" data-testid={`currency-mismatch-currencies-${row.contractId}`}>
                    {t('contracts.currencyMismatches.currencyPair', {
                      contractCurrency: row.contractCurrencyCode,
                      orgCurrency: row.orgCurrencyCode,
                    })}
                  </td>
                  {/* A calendar day, sent as midnight UTC: read as a moment it would be the day before in America. */}
                  <td className="px-3 py-3">{formatDate(row.nextBillingAt?.slice(0, 10) ?? null)}</td>
                  <td className="px-3 py-3" data-testid={`currency-mismatch-eligibility-${row.contractId}`}>
                    <span className={row.activeChangeEligible ? 'text-success' : 'text-muted-foreground'}>
                      {eligibilityLabel(row)}
                    </span>
                    {row.blockingDraftInvoiceIds.length > 0 && (
                      <span className="ml-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                        {t('contracts.currencyMismatches.blockingDrafts', { count: row.draftMonetaryInvoiceCount })}
                      </span>
                    )}
                    <BlockingDrafts drafts={row.blockingDraftInvoices ?? []} count={row.draftMonetaryInvoiceCount} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {failed === 'page' && (
        <ErrorState
          testId="currency-mismatches-error"
          title={t('contracts.currencyMismatches.loadMoreError')}
          onRetry={() => void loadMore()}
          busy={loadingMore}
        />
      )}
      {nextCursor && failed === null && (
        <button
          type="button"
          onClick={() => void loadMore()}
          disabled={loadingMore}
          data-testid="currency-mismatches-load-more"
          className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
        >
          {loadingMore ? t('contracts.currencyMismatches.loading') : t('contracts.currencyMismatches.loadMore')}
        </button>
      )}
      </StateRegion>
    </div>
  );
}
