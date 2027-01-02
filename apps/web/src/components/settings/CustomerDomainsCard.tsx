import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authNext';
import { stateBadgeClass, stateLabel } from './orgDomains/labels';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { EntityLink, WHOLE_ENTITY_NAME } from '../shared/EntityLink';
import { ListPager } from '../shared/list/ListPager';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import { CardActions, CardField, DataCard, ResponsiveTable } from '../shared/ResponsiveTable';
import { SortableTh } from '../shared/SortableTh';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { useSortedPages } from './useSortedPages';
import { DOMAIN_VERIFICATION_METHODS, orgDomainsHref, type CustomerDomainView, type DomainVerificationMethod } from './orgDomains/types';

/**
 * One row of `GET /ticket-config/inbound-domains`. The verification fields are
 * additive (portal registration W5); an older API sends none, which reads as
 * a declared row.
 */
interface DomainRow {
  id: string;
  domain: string;
  orgId: string;
  /** Null for an organization whose name the read did not find. */
  orgName: string | null;
  state?: CustomerDomainView['state'];
  method?: DomainVerificationMethod | null;
}

const NONE: DomainRow[] = [];
const COLUMNS = ['domain', 'org', 'status'] as const;

function rowState(row: DomainRow): Pick<CustomerDomainView, 'state' | 'method'> {
  const method = row.method && (DOMAIN_VERIFICATION_METHODS as readonly string[]).includes(row.method) ? row.method : null;
  if (row.state === 'verified' && method) return { state: 'verified', method };
  if (row.state === 'pending_dns') return { state: 'pending_dns', method: null };
  return { state: 'declared', method: null };
}

/**
 * Ticketing › Email: a read-only, partner-wide summary of customer email
 * domains. Domains are managed per organization, under Organization › Domains
 * (W5, spec §5.4 / §9 Q3: one home for the concept); each row links there.
 */
export function CustomerDomainsCard() {
  const { t } = useTranslation('settings');
  const read = useRead<DomainRow[]>('/ticket-config/inbound-domains', async (url, signal) => {
    const res = await fetchWithAuth(url);
    if (res.status === 401 && !signal.aborted) void navigateTo(loginPathWithNext(), { replace: true });
    const body = await readBody<{ data?: DomainRow[] }>(res);
    if (!Array.isArray(body.data)) throw new Error('inbound domains load returned an unexpected body');
    return body.data;
  });

  const opens = useOpensRecords();
  const list = useSortedPages({
    rows: read.data ?? NONE,
    testId: 'customer-domains',
    // The address of Ticketing settings names the open tab and nothing else.
    inAddress: false,
    valueOf: {
      domain: (row) => row.domain,
      org: (row) => row.orgName,
      status: (row) => stateLabel(t, rowState(row)),
    },
  });

  const label: Record<(typeof COLUMNS)[number], string> = {
    domain: t('customerDomainsCard.columns.domain'),
    org: t('common:labels.organization'),
    status: t('customerDomainsCard.columns.status'),
  };
  const organization = (row: DomainRow) => (
    <EntityLink kind="org" id={opens.org ? row.orgId : ''} name={row.orgName ?? t('common:states.unknown')} tone="muted" className={WHOLE_ENTITY_NAME} />
  );
  const status = (row: DomainRow, testId?: string) => {
    const state = rowState(row);
    return (
      <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${stateBadgeClass(state.state)}`} data-testid={testId}>
        {stateLabel(t, state)}
      </span>
    );
  };
  const manage = (row: DomainRow, testId: string, className = '') => (
    <a href={orgDomainsHref(row.orgId)} className={`text-primary hover:underline ${className}`} data-testid={testId}>
      {t('customerDomainsCard.actions.manage')}
    </a>
  );

  // Only an administrator reads this list: for anybody else there is nothing to show.
  if (read.error?.kind === 'forbidden') return null;

  return (
    <section className="rounded-lg border p-4" data-testid="customer-domains-card">
      <h2 className="mb-1 text-sm font-semibold">{t('customerDomainsCard.title')}</h2>
      <p className="mb-3 text-xs text-muted-foreground" data-testid="customer-domains-managed-per-org">
        {t('customerDomainsCard.managedPerOrg')}
      </p>

      <ReadRegion
        read={read}
        label={t('customerDomainsCard.title')}
        errorTitle={t('customerDomainsCard.errors.load')}
        layout="rows"
        size="sm"
        testId="customer-domains"
      >
        {(rows) => (rows.length === 0 ? (
          <p className="px-2 py-3 text-sm text-muted-foreground" data-testid="customer-domains-empty">{t('customerDomainsCard.emptySummary')}</p>
        ) : (
          <>
            <ResponsiveTable
              variant="flat"
              table={(
                <table className="min-w-full divide-y text-sm">
                  <thead className="text-left text-xs text-muted-foreground">
                    <tr>
                      {COLUMNS.map((key) => <SortableTh key={key} {...list.column(key, label[key])} className="px-2 py-2" />)}
                      <th className="sticky right-0 bg-background px-2 py-2 font-medium">
                        <span className="sr-only">{t('common:labels.actions')}</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {list.pageRows.map((row) => (
                      <tr key={row.id} data-testid={`customer-domain-row-${row.id}`}>
                        <td className="px-2 py-2 font-medium">{row.domain}</td>
                        <td className="px-2 py-2">{organization(row)}</td>
                        <td className="px-2 py-2">{status(row, `customer-domain-state-${row.id}`)}</td>
                        <td className="sticky right-0 bg-background px-2 py-2 text-right">{manage(row, `customer-domain-manage-${row.id}`)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              cards={(
                <>
                  {rows.length > 1 && (
                    <ListSortSelect {...list.sortSelect} options={COLUMNS.map((key) => ({ key, label: label[key] }))} />
                  )}
                  {list.pageRows.map((row) => (
                    <div key={row.id} data-testid={`customer-domain-card-${row.id}`}>
                      <DataCard>
                        <p className="break-all font-medium">{row.domain}</p>
                        <div className="mt-2 space-y-1">
                          <CardField label={label.org}>{organization(row)}</CardField>
                          <CardField label={label.status}>{status(row)}</CardField>
                        </div>
                        <CardActions className="flex justify-end">
                          {manage(row, `customer-domain-card-manage-${row.id}`, 'inline-flex items-center justify-center')}
                        </CardActions>
                      </DataCard>
                    </div>
                  ))}
                </>
              )}
            />
            {list.pager && <ListPager {...list.pager} />}
          </>
        ))}
      </ReadRegion>
    </section>
  );
}
