import type { TFunction } from 'i18next';
import { cn } from '@/lib/utils';
import type { ListColumn } from '../../shared/list';
import { EntityLink } from '../../shared/EntityLink';
import { type Quote, STATUS_ROLES, formatDate, formatMoney } from './quoteTypes';
import { ROW_LINK_CLASS } from '../shared/listChrome';
import { StatusPill } from '../shared/StatusPill';

const num = (s: string | null | undefined) => { const n = Number(s); return Number.isFinite(n) ? n : 0; };
const cents = (s: string | null | undefined) => Math.round(num(s) * 100);

export const QUOTE_COLUMNS = ['number', 'organization', 'status', 'total', 'created'];
/** The orders that GET /quotes takes. */
export const QUOTE_SORTS: readonly string[] = ['created', 'total'];

/**
 * Deposit chip; null without a deposit. A converted quote whose invoice carries
 * the deposit shows the money state (compared in cents), any other a neutral marker.
 */
function depositBadge(q: Quote, t: TFunction<'billing'>): { label: string; className: string } | null {
  if (q.status === 'converted' && q.invoiceDepositDue != null) {
    return cents(q.invoiceAmountPaid) >= cents(q.invoiceDepositDue)
      ? { label: t('quotes.page.deposit.paid'), className: 'bg-success/10 text-success' }
      : { label: t('quotes.page.deposit.unpaid'), className: 'bg-warning/10 text-warning' };
  }
  return (q.depositType ?? 'none') === 'none' ? null : { label: t('quotes.page.deposit.deposit'), className: 'bg-muted text-muted-foreground' };
}

/**
 * The amount of a quote. The list carries only the first-period total; on a
 * recurring quote that differs from what is due on acceptance, so it says so.
 */
export function QuoteAmount({ quote, t }: { quote: Quote; t: TFunction<'billing'> }) {
  return (
    <>
      {formatMoney(quote.total, quote.currencyCode)}
      {(Number(quote.monthlyRecurringTotal) > 0 || Number(quote.annualRecurringTotal) > 0) && (
        <span className="text-xs text-muted-foreground"> /{t('quotes.page.table.firstPeriodSuffix')}</span>
      )}
    </>
  );
}

export function quoteColumns(t: TFunction<'billing'>, orgName: (id: string) => string, showOrg: boolean): ListColumn<Quote>[] {
  return [
    {
      id: 'number', label: t('quotes.page.table.number'), locked: true, card: 'title',
      cell: (quote) => (
        <div className="font-medium">
          <a
            href={`/billing/quotes/${quote.id}`}
            data-testid={`quotes-row-link-${quote.id}`}
            // A draft without a number shows a dash; the Status column says Draft. The link still needs a name.
            aria-label={quote.quoteNumber ? undefined : t('quotes.page.table.draftQuote')}
            className={cn(ROW_LINK_CLASS, 'whitespace-nowrap')}
          >
            {quote.quoteNumber ?? <span aria-hidden="true" className="text-muted-foreground">—</span>}
          </a>
          {quote.title?.trim() && (
            <div className="mt-0.5 max-w-[18rem] truncate text-xs font-normal text-muted-foreground" data-testid={`quotes-title-${quote.id}`}>
              {quote.title}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'organization', label: t('common:labels.organization'), available: () => showOrg,
      cell: (quote) => <EntityLink kind="org" id={quote.orgId} name={orgName(quote.orgId)} tone="muted" />,
    },
    {
      id: 'status', label: t('common:labels.status'), card: 'subtitle',
      cell: (quote) => {
        const badge = depositBadge(quote, t);
        return (
          <span className="flex flex-wrap items-center gap-1.5">
            <StatusPill
              role={STATUS_ROLES[quote.status].role}
              label={t(/* i18n-dynamic */ `quotes.status.${quote.status}`)}
              className={STATUS_ROLES[quote.status].className}
              testId={`quotes-status-${quote.id}`}
            />
            {badge && (
              <span className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${badge.className}`} data-testid={`quotes-deposit-badge-${quote.id}`}>
                {badge.label}
              </span>
            )}
          </span>
        );
      },
    },
    { id: 'total', label: t('quotes.page.table.total'), sortKey: 'total', align: 'right', cell: (quote) => <span className="tabular-nums"><QuoteAmount quote={quote} t={t} /></span> },
    { id: 'created', label: t('quotes.page.table.created'), sortKey: 'created', cell: (quote) => <span className="text-muted-foreground">{formatDate(quote.createdAt)}</span> },
  ];
}
