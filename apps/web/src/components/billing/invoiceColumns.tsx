import type { TFunction } from 'i18next';
import { cn } from '@/lib/utils';
import type { ListColumn } from '../shared/list';
import { EntityLink } from '../shared/EntityLink';
import { MissingValue } from '../shared/states/MissingValue';
import { titleWhileCut } from '../shared/titleWhileCut';
import { invoiceStateLabel } from './invoiceListFilter';
import { type InvoiceSummary, STATUS_ROLES, formatDate, formatMoney } from './invoiceTypes';
import { ROW_LINK_CLASS } from './shared/listChrome';
import { StatusPill } from './shared/StatusPill';

const num = (s: string | null | undefined) => { const n = Number(s); return Number.isFinite(n) ? n : 0; };
const cents = (s: string | null | undefined) => Math.round(num(s) * 100);

export const INVOICE_COLUMNS = ['number', 'organization', 'issued', 'due', 'total', 'balance', 'status'];
/** The orders that GET /invoices takes. */
export const INVOICE_SORTS: readonly string[] = ['issued', 'due', 'total', 'balance'];

/** Deposit badge (as in the portal): unpaid while amountPaid < depositDue, none without a deposit. Compared in cents. */
function DepositBadge({ invoice, t }: { invoice: InvoiceSummary; t: TFunction<'billing'> }) {
  // A reissued draft and a void invoice keep their deposit, but nobody can pay it.
  if (invoice.depositDue == null || invoice.status === 'draft' || invoice.status === 'void') return null;
  const unpaid = cents(invoice.amountPaid) < cents(invoice.depositDue);
  return (
    <span
      className={cn('inline-flex rounded-full px-2 py-1 text-xs font-medium', unpaid ? 'bg-warning/10 text-warning' : 'bg-success/10 text-success')}
      data-testid={`invoices-deposit-${unpaid ? 'unpaid' : 'paid'}-${invoice.id}`}
    >
      {unpaid ? t('billing:invoicesPage.deposit.unpaid') : t('billing:invoicesPage.deposit.paid')}
    </span>
  );
}

export function invoiceColumns(t: TFunction<'billing'>, orgName: (id: string) => string, showOrg: boolean): ListColumn<InvoiceSummary>[] {
  return [
    {
      id: 'number', label: t('billing:invoicesPage.table.number'), locked: true, card: 'title',
      cell: (inv) => (
        <span className="flex items-center gap-2 font-medium">
          <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', inv.status === 'overdue' ? 'bg-destructive' : 'bg-transparent')} aria-hidden="true" />
          <a
            href={`/billing/invoices/${inv.id}`}
            data-testid={`invoices-row-link-${inv.id}`}
            className={cn(ROW_LINK_CLASS, 'min-w-0')}
          >
            <span className="block truncate" onPointerEnter={titleWhileCut}>
              {inv.invoiceNumber ?? t('billing:invoicesPage.table.draftInvoice')}
            </span>
          </a>
        </span>
      ),
    },
    {
      id: 'organization', label: t('common:labels.organization'), available: () => showOrg,
      cell: (inv) => <div className="sm:max-w-48 2xl:max-w-sm"><EntityLink kind="org" id={inv.orgId} name={orgName(inv.orgId)} tone="muted" /></div>,
    },
    { id: 'issued', label: t('billing:invoicesPage.table.issued'), sortKey: 'issued', cell: (inv) => <span className="text-muted-foreground">{formatDate(inv.issueDate)}</span> },
    {
      id: 'due', label: t('billing:invoicesPage.table.due'), sortKey: 'due',
      cell: (inv) => <span className={inv.status === 'overdue' ? 'font-medium text-destructive' : 'text-muted-foreground'}>{formatDate(inv.dueDate)}</span>,
    },
    { id: 'total', label: t('billing:invoicesPage.table.total'), sortKey: 'total', align: 'right', cell: (inv) => <span className="tabular-nums">{formatMoney(inv.total, inv.currencyCode)}</span> },
    {
      id: 'balance', label: t('billing:invoicesPage.table.balance'), sortKey: 'balance', align: 'right',
      cell: (inv) => (
        <span className={cn('tabular-nums', num(inv.balance) > 0 && inv.status !== 'void' && inv.status !== 'refunded' ? 'font-medium' : 'text-muted-foreground')}>
          {inv.status === 'void' ? <MissingValue reason="notApplicable" /> : formatMoney(inv.balance, inv.currencyCode)}
        </span>
      ),
    },
    {
      id: 'status', label: t('common:labels.status'), card: 'subtitle',
      cell: (inv) => (
        <span className="flex flex-wrap items-center gap-1.5">
          <StatusPill
            role={STATUS_ROLES[inv.status].role}
            label={invoiceStateLabel(t, inv)}
            className={STATUS_ROLES[inv.status].className}
            testId={`invoices-status-${inv.id}`}
          />
          <DepositBadge invoice={inv} t={t} />
        </span>
      ),
    },
  ];
}
