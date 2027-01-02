import { useCallback, useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { readTicketInvoices, type TicketInvoice } from '../../lib/api/invoices';
import { parseDateOnly } from '../../lib/dateOnly';
import { formatDate } from '../../lib/dateTimeFormat';
import { usePermissions } from '../../lib/permissions';
import { onBillingChanged } from '../../lib/timerActions';
import { invoiceName, invoiceStateLabel } from '../billing/invoiceListFilter';
import { EntityLink } from '../shared/EntityLink';

/** The drafts and invoices that hold work of this ticket. Nothing for a person who may not read invoices. */
export default function TicketInvoiceLinks({ ticketId, readAgain = 0 }: {
  ticketId: string;
  /** Another number reads the list again, e.g. after an invoice was made. */
  readAgain?: number;
}) {
  const { t } = useTranslation('billing');
  const { can } = usePermissions();
  const mayRead = can('invoices', 'read');
  const [held, setHeld] = useState<{ of: string; invoices: TicketInvoice[]; failed: boolean } | null>(null);
  const seq = useRef(0);
  const read = useCallback(async () => {
    if (!mayRead) return;
    const mine = ++seq.current;
    let invoices: TicketInvoice[] | null = null;
    try { invoices = await readTicketInvoices(ticketId); } catch { /* said below */ }
    if (mine !== seq.current) return;
    // What an earlier read returned stays beside the message.
    setHeld((was) => ({ of: ticketId, invoices: invoices ?? (was?.of === ticketId ? was.invoices : []), failed: invoices === null }));
  }, [ticketId, mayRead]);
  useEffect(() => {
    void read();
    const off = onBillingChanged(() => void read());
    return () => { seq.current += 1; off(); };
  }, [read, readAgain]);

  const shown = mayRead && held?.of === ticketId ? held : null;
  if (!shown || (shown.invoices.length === 0 && !shown.failed)) return null;
  return (
    <div className="mb-3 space-y-1 text-xs" data-testid="ticket-invoices">
      {shown.invoices.length > 0 && (
        <>
          <p className="text-muted-foreground">{t('ticketInvoices.heading')}</p>
          <ul className="space-y-1">
            {shown.invoices.map((invoice) => (
              <li key={invoice.id} className="flex flex-wrap items-baseline gap-x-2">
                <EntityLink kind="invoice" id={invoice.id} name={invoiceName(t, invoice)} className="font-medium" testId={`ticket-invoice-link-${invoice.id}`} />
                <span className="text-muted-foreground">
                  {invoiceStateLabel(t, invoice)} · {formatDate(invoice.issueDate ? parseDateOnly(invoice.issueDate) : invoice.createdAt, { dateStyle: 'medium' })}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {shown.failed && (
        <p className="flex flex-wrap items-center gap-2" role="status" data-testid="ticket-invoices-failed">
          <span>{t('ticketInvoices.failed')}</span>
          <button type="button" onClick={() => void read()} className="rounded-md border px-2 py-0.5 hover:bg-muted" data-testid="ticket-invoices-retry">
            {t('common:actions.retry')}
          </button>
        </p>
      )}
    </div>
  );
}
