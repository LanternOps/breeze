import { withBase } from '@/lib/basePath';
import { Receipt } from 'lucide-react';
import { portalApi, type InvoiceSummary } from '@/lib/api';
import { money, shortDate } from '@/lib/format';
import { STATUS_LABELS, amountOwed, hasNoBalance, statusTone } from '@/lib/invoiceStatus';
import { depositBadgeState } from '@/lib/invoiceDeposit';
import { cn } from '@/lib/utils';
import { ROW, CELL, TH, PageHeader, StatusMark, EmptyState, LoadFailed, Pager } from './ui';
import { BilledByMonth } from './BilledByMonth';
import { PAGE_SIZE, PAST_CACHE, usePagedList, type FirstPage } from './usePagedList';

interface InvoiceListProps extends FirstPage {
  invoices: InvoiceSummary[];
}

export function InvoiceList({ invoices: firstRows, total, error }: InvoiceListProps) {
  const list = usePagedList('Invoices', { rows: firstRows, total, error }, (page) =>
    portalApi.getInvoices({ page, limit: PAGE_SIZE }, PAST_CACHE),
  );
  const { rows: invoices, complete } = list;

  // The ledger totals itself, like a real register. Only when every invoice
  // shares one currency — a mixed-currency sum would be a made-up number.
  // Invoices on which nothing is owed (void, refunded) are not part of it.
  // Over one page of a longer list it is a sum of that page, and says so.
  const owing = invoices.filter((i) => amountOwed(i) > 0);
  const counted = owing.length > 0 ? owing : invoices;
  const currencies = new Set(counted.map((i) => i.currencyCode));
  const outstanding =
    currencies.size === 1 ? owing.reduce((sum, i) => sum + amountOwed(i), 0) : null;

  return (
    <div>
      <PageHeader title="Invoices" lede="Your account with us, always current." />

      <div {...list.regionProps}>
      {list.failed ? (
        <LoadFailed what="your invoices" data-testid="portal-invoices-error" {...list.retryProps} />
      ) : invoices.length === 0 ? (
        <EmptyState icon={<Receipt className="h-10 w-10" strokeWidth={1.5} />} title="No invoices">
          <p className="mt-1 text-sm text-muted-foreground">
            Nothing on file yet — your first invoice will land here.
          </p>
        </EmptyState>
      ) : (
        <>
        {complete && <BilledByMonth invoices={invoices} />}
        <div className={cn('overflow-x-auto', list.busy && 'opacity-60')}>
          <table className="block w-full sm:table sm:min-w-[44rem]">
            <thead className="hidden border-b border-border sm:table-header-group">
              <tr>
                <th scope="col" className={cn(TH, 'text-left')}>Number</th>
                <th scope="col" className={cn(TH, 'text-left')}>Issued</th>
                <th scope="col" className={cn(TH, 'text-left')}>Due</th>
                <th scope="col" className={cn(TH, 'text-right')}>Total</th>
                <th scope="col" className={cn(TH, 'text-right')}>Balance</th>
                <th scope="col" className={cn(TH, 'text-left')}>Status</th>
              </tr>
            </thead>
            <tbody className="block divide-y divide-border/70 sm:table-row-group">
              {invoices.map((inv) => (
                <tr key={inv.id} className={ROW}>
                  {/* order-* reorders the card: identifier and status share the
                      first line, the balance owed is the largest element, and
                      the totals and dates trail as muted supporting detail. */}
                  <td className={cn(CELL, 'order-1 grow')}>
                    {/* The work's name is how the customer knows the bill; the
                        number is the filing handle and trails muted. */}
                    <a className="font-semibold text-foreground underline-offset-4 hover:underline" href={withBase(`/invoices/${inv.id}`)}>
                      {inv.title || (inv.invoiceNumber ?? inv.id.slice(0, 8))}
                    </a>
                    {inv.title && (
                      <p className="text-figures text-xs text-muted-foreground sm:text-sm">
                        {inv.invoiceNumber ?? inv.id.slice(0, 8)}
                      </p>
                    )}
                  </td>
                  <td className={cn(CELL, 'order-5 text-xs text-muted-foreground sm:text-sm')}>
                    <span className="sm:hidden">Issued </span>
                    <span className="text-figures">{shortDate(inv.issueDate)}</span>
                  </td>
                  <td className={cn(CELL, 'order-6 text-xs text-muted-foreground sm:text-sm')}>
                    <span className="sm:hidden">Due </span>
                    <span className="text-figures">{shortDate(inv.dueDate)}</span>
                  </td>
                  <td
                    className={cn(
                      CELL,
                      'order-4 text-xs text-muted-foreground sm:text-right sm:text-sm sm:text-foreground'
                    )}
                  >
                    <span className="sm:hidden">Total </span>
                    <span className="text-figures">{money(inv.total, inv.currencyCode)}</span>
                  </td>
                  <td className={cn(CELL, 'order-3 basis-full sm:basis-auto sm:text-right sm:text-sm')}>
                    {/* A settled invoice must not headline "$0.00 balance due"
                        on the phone card — lead with what was paid instead. */}
                    {hasNoBalance(inv.status) ? (
                      <>
                        <span className="text-figures font-display text-xl font-semibold text-muted-foreground sm:hidden">
                          {money(inv.total, inv.currencyCode)}
                        </span>
                        <span className="ml-1.5 text-xs text-muted-foreground sm:sr-only">nothing owed</span>
                        <span aria-hidden="true" className="hidden text-muted-foreground sm:inline">—</span>
                      </>
                    ) : Number(inv.balance) > 0 ? (
                      <>
                        <span className="text-figures font-display text-xl font-semibold sm:text-base">
                          {money(inv.balance, inv.currencyCode)}
                        </span>
                        <span className="ml-1.5 text-xs text-muted-foreground sm:hidden">balance due</span>
                      </>
                    ) : (
                      <>
                        <span className="text-figures font-display text-xl font-semibold text-muted-foreground sm:hidden">
                          {money(inv.total, inv.currencyCode)}
                        </span>
                        <span className="ml-1.5 text-xs text-muted-foreground sm:hidden">paid in full</span>
                        {/* A settled balance is not a serif moment: the money
                            voice speaking "$0.00" dilutes the one figure that
                            matters. Quiet sans, muted. */}
                        <span className="text-figures hidden text-muted-foreground sm:inline sm:text-sm">
                          {money(inv.balance, inv.currencyCode)}
                        </span>
                      </>
                    )}
                  </td>
                  <td className={cn(CELL, 'order-2 shrink-0')}>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                      <StatusMark tone={statusTone(inv.status)}>
                        {STATUS_LABELS[inv.status]}
                      </StatusMark>
                      {/* Deposit is context, not a second state: plain text so
                          the row keeps ONE mark. Unpaid keeps the amber text
                          (the customer should act); paid stays muted. */}
                      {(() => {
                        const deposit = depositBadgeState(inv);
                        if (!deposit) return null;
                        return deposit === 'unpaid' ? (
                          <span className="text-xs font-medium text-warning-on-tint" data-testid="deposit-unpaid-badge">
                            Deposit unpaid
                          </span>
                        ) : (
                          <span className="text-xs font-medium text-muted-foreground" data-testid="deposit-paid-badge">
                            Deposit paid
                          </span>
                        );
                      })()}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {outstanding !== null && (
            <div
              className="flex items-baseline justify-between gap-x-4 border-t border-border px-4 pt-3.5"
              data-testid="invoice-ledger-foot"
            >
              <span className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {complete
                  ? outstanding > 0 ? 'Total outstanding' : 'All settled'
                  : outstanding > 0 ? 'Outstanding on this page' : 'Nothing outstanding on this page'}
              </span>
              <span className="text-figures font-display text-lg font-semibold text-foreground">
                {money(outstanding, counted[0].currencyCode)}
              </span>
            </div>
          )}
        </div>
        </>
      )}
      <Pager {...list.pagerProps} />
      </div>
    </div>
  );
}

export default InvoiceList;
