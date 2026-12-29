import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { ContractBillingPeriod, ContractCurrencyBlockerRow } from '../../lib/api/contracts';
import { formatDate, formatMoney } from '../billing/invoiceTypes';
import { InvoiceNameLink } from './contractLinks';

interface Props {
  ids: string[];
  /** What the refusal said about the rows; one that it did not describe has none. */
  rows: ContractCurrencyBlockerRow[];
  /** The ids are invoices, so each leads to one even when it is not described. */
  areInvoices: boolean;
  periods: ContractBillingPeriod[];
}

/** The rows that block a change of currency, by what a person can recognise. */
export default function CurrencyBlockerList({ ids, rows, areInvoices, periods }: Props) {
  const { t } = useTranslation('billing');
  return (
    <ul className="mt-2 space-y-1">
      {ids.map((id) => {
        const row = rows.find((r) => r.id === id);
        const period = row?.periodStart ? row : periods.find((p) => p.id === id || p.invoiceId === id);
        const invoiceId = row?.invoiceId ?? (areInvoices ? id : null);
        const facts = [
          row?.description,
          period?.periodStart && period.periodEnd ? `${formatDate(period.periodStart)} – ${formatDate(period.periodEnd)}` : null,
          row?.invoiceTotal && row.currencyCode ? formatMoney(row.invoiceTotal, row.currencyCode) : null,
          !period?.periodStart && row?.invoiceCreatedAt
            ? t('contracts.currency.blockerRow.createdOn', { date: formatDate(row.invoiceCreatedAt) }) : null,
        ].filter(Boolean);
        return (
          <li key={id} data-testid={`contract-currency-blocker-${id}`} className="flex flex-wrap gap-x-2">
            {invoiceId && <InvoiceNameLink id={invoiceId} number={row?.invoiceNumber} status={row?.invoiceStatus} />}
            {facts.map((fact) => <span key={fact}>{fact}</span>)}
            {!invoiceId && facts.length === 0 && <span>{t('contracts.currency.blockerRow.notDescribed')}</span>}
          </li>
        );
      })}
    </ul>
  );
}
