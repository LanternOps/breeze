import type { TFunction } from 'i18next';
import { CONTRACT_STATUS_ROLES, type ContractSummary } from '../../lib/api/contracts';
import { formatDate, formatMoney } from '../billing/invoiceTypes';
import { ROW_LINK_CLASS } from '../billing/shared/listChrome';
import { StatusPill } from '../billing/shared/StatusPill';
import { EntityLink } from '../shared/EntityLink';
import type { ListColumn } from '../shared/list';

export const CONTRACT_COLUMNS = ['name', 'org', 'status', 'start', 'cadence', 'nextBill', 'estimate'];
/** The orders that GET /contracts takes. */
export const CONTRACT_SORTS: readonly string[] = ['name', 'org', 'status', 'estimate', 'start'];

function cadence(months: number, t: TFunction<'billing'>): string {
  if (months === 1) return t('contracts.shared.cadence.monthly');
  if (months === 3) return t('contracts.shared.cadence.quarterly');
  if (months === 12) return t('contracts.shared.cadence.annual');
  return t('contracts.shared.cadence.custom', { count: months });
}

export function contractColumns(t: TFunction<'billing'>, orgName: (id: string) => string, showOrg: boolean): ListColumn<ContractSummary>[] {
  return [
    {
      id: 'name', label: t('common:labels.name'), sortKey: 'name', locked: true, card: 'title',
      cell: (contract) => (
        <span className="font-medium">
          <a href={`/contracts/${contract.id}`} data-testid={`contract-row-link-${contract.id}`} className={ROW_LINK_CLASS}>
            {contract.name}
          </a>
          {/* #10361: a draft that an accepted quote created bills nothing until someone
              activates it — mark it so it cannot pass for a hand-started draft. */}
          {contract.status === 'draft' && contract.sourceQuote && (
            <a
              href={`/billing/quotes/${contract.sourceQuote.id}`}
              data-testid={`contract-from-quote-${contract.id}`}
              className="ml-2 inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 align-middle text-xs font-normal text-primary hover:bg-primary/20"
            >
              {contract.sourceQuote.quoteNumber
                ? t('contracts.contractsList.fromQuoteReady', { number: contract.sourceQuote.quoteNumber })
                : t('contracts.contractsList.fromQuoteReadyUnnumbered')}
            </a>
          )}
        </span>
      ),
    },
    {
      id: 'org', label: t('common:labels.organization'), sortKey: 'org', available: () => showOrg,
      cell: (contract) => <EntityLink kind="org" id={contract.orgId} name={orgName(contract.orgId)} tone="muted" />,
    },
    {
      id: 'status', label: t('common:labels.status'), sortKey: 'status', card: 'subtitle',
      cell: (contract) => (
        <StatusPill
          role={CONTRACT_STATUS_ROLES[contract.status].role}
          label={t(/* i18n-dynamic */ `contracts.shared.status.${contract.status}`)}
          className={CONTRACT_STATUS_ROLES[contract.status].className}
          testId={`contract-status-${contract.id}`}
        />
      ),
    },
    { id: 'start', label: t('contracts.contractsList.table.startDate'), sortKey: 'start', cell: (contract) => formatDate(contract.startDate) },
    { id: 'cadence', label: t('contracts.contractsList.table.cadence'), cell: (contract) => cadence(contract.intervalMonths, t) },
    { id: 'nextBill', label: t('contracts.contractsList.table.nextBill'), cell: (contract) => formatDate(contract.nextBillingAt) },
    {
      id: 'estimate', label: t('contracts.contractsList.table.estimatedPerPeriod'), sortKey: 'estimate', align: 'right',
      cell: (contract) => (
        <span
          className="tabular-nums"
          data-testid={`contract-estimate-${contract.id}`}
          title={contract.estimateError ? t('contracts.list.estimateUnavailable') : undefined}
        >
          {contract.estimatedPeriodValue != null ? formatMoney(contract.estimatedPeriodValue, contract.currencyCode) : '—'}
          {contract.estimateError && <span className="sr-only">{t('contracts.list.estimateUnavailable')}</span>}
        </span>
      ),
    },
  ];
}
