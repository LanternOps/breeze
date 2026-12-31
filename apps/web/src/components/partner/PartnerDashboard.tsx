import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Building2, FileBarChart2, Laptop, Search, ShieldCheck } from 'lucide-react';
import { formatNumber } from '@/lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';
import { applyOrgSwitch, keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { usePermissions } from '@/lib/permissions';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { ApproximateMoneyLine } from '@/components/billing/shared/ApproximateMoneyLine';
import { formatMoney, sumByCurrency } from '@/components/billing/shared/format';
import { encodeAlertsHash } from '../alerts/alertsHash';
import { OPEN_ALERT_STATUSES } from '../dashboard/dashboardLinks';
import { devicesListHref } from '../devices/list/devicesHref';
import { ENTITY_LINK_CLASS, EntityLink } from '../shared/EntityLink';
import { FilterSelect } from '../shared/FilterSelect';
import { PageHeader } from '../shared/PageHeader';
import { MissingValue } from '../shared/states/MissingValue';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import PartnerDevices from './PartnerDevices';
import {
  DEFAULT_PARTNER_VIEW,
  arrangeOrganizations,
  readPartnerOrganizations,
  readPartnerView,
  writePartnerView,
  type PartnerSortKey,
  type PartnerView,
} from './partnerPortfolio';

const OPEN_ALERTS_HASH = encodeAlertsHash({ status: [...OPEN_ALERT_STATUSES] });
const HEADER_LINK = 'inline-flex items-center gap-2 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted';

/** '$12,300.00 + €4,100.00' across currencies; a dash for an empty book. The
 *  join string matches every other money rollup in the app. */
function renderByCurrency(groups: { code: string; amount: number }[]): string {
  if (groups.length === 0) return '—';
  return groups.map((group) => formatMoney(group.amount, group.code)).join(' + ');
}

/**
 * The way to a list over every organization. While the header names one, the
 * address alone would open that organization's rows, in a new tab too: then it is
 * a button, which leaves the organization first.
 */
function EveryOrganizationLink({ href, className, testId, children }: {
  href: string;
  className: string;
  testId: string;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  const headerOrgId = useOrgStore((state) => state.currentOrgId);
  if (!headerOrgId) return <a href={href} className={className} data-testid={testId}>{children}</a>;
  return (
    <button
      type="button"
      className={className}
      data-testid={testId}
      title={t('longTail.partner.PartnerDashboard.leavesOrganization')}
      onClick={() => void applyOrgSwitch(null, t('layout.org.toast.showingAll'), href)}
    >
      {children}
    </button>
  );
}

/** One value with its name: the name on the left, the value on the right, at every width. */
function Fact({ icon, label, children }: { icon: ReactNode; label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/30 px-3 py-2 text-sm">
      <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
        {icon}
        <span>{label}</span>
      </div>
      <span className="font-semibold text-foreground">{children}</span>
    </div>
  );
}

export default function PartnerDashboard() {
  usePageHistory();
  // The page is of every organization, whichever the header names: its view still holds.
  useEffect(() => keepHashAcrossOrgSwitch(() => window.location.hash), []);
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { permissions, can } = usePermissions();
  const canReadAlerts = can('alerts', 'read');
  const [payload, setPayload] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [view, setView] = useHashState<PartnerView>(DEFAULT_PARTNER_VIEW, readPartnerView);
  // In place, as the shared lists do: typing leaves no steps for Back.
  const changeView = (patch: Partial<PartnerView>) => {
    const next = { ...view, ...patch };
    setView(next);
    const { pathname, search, hash } = window.location;
    replaceUrl(`${pathname}${search}${writePartnerView(hash, next)}`);
  };

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth('/partner/dashboard', { skipOrgIdInjection: true });
      if (!response.ok) throw new Error(stableT('longTail.partner.PartnerDashboard.errors.fetchFailed'));
      setPayload(await response.json());
    } catch (err) {
      setError(err instanceof Error ? err.message : stableT('longTail.partner.PartnerDashboard.errors.fetchFailed'));
    } finally {
      setLoading(false);
    }
  }, [stableT]);

  useEffect(() => {
    void load();
  }, [load]);

  const organizations = useMemo(
    () => readPartnerOrganizations(payload, (index) => t('longTail.partner.PartnerDashboard.fallbackOrganization', { index })),
    [payload, t],
  );
  const shown = useMemo(() => arrangeOrganizations(organizations, view.search, view.sort), [organizations, view]);
  // Portfolio MRR, segmented by the currency each contract was stamped in:
  // never one summed figure wearing a single (wrong) currency label.
  const portfolioByCurrency = useMemo(
    () => sumByCurrency(organizations.flatMap((org) =>
      org.mrrByCurrency.map((group) => ({ amount: group.amount, currencyCode: group.code })))),
    [organizations],
  );

  const alertsUnavailable = permissions === undefined
    ? <MissingValue reason="notReported" />
    : (
      <span className="font-normal text-muted-foreground" title={t('longTail.partner.PartnerDashboard.alertsNotReadable')}>
        {t('longTail.partner.PartnerDashboard.notAvailable')}
      </span>
    );
  const totalDevices = organizations.reduce((sum, org) => sum + org.deviceCount, 0);
  const totalAlerts = organizations.reduce((sum, org) => sum + org.alertCount, 0);
  const countLink = (href: string, count: number, label: string) => count === 0
    ? formatNumber(count)
    : <a href={href} aria-label={label} className={ENTITY_LINK_CLASS}>{formatNumber(count)}</a>;

  const header = (
    <PageHeader
      title={t('longTail.partner.PartnerDashboard.title')}
      description={t('longTail.partner.PartnerDashboard.description')}
      actions={
        <>
          {canReadAlerts && (
            <EveryOrganizationLink href={`/alerts${OPEN_ALERTS_HASH}`} className={HEADER_LINK} testId="partner-view-open-alerts">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              {t('longTail.partner.PartnerDashboard.viewOpenAlerts')}
            </EveryOrganizationLink>
          )}
          {can('reports', 'read') && (
            <a href="/reports" className={HEADER_LINK}>
              <FileBarChart2 className="h-4 w-4" aria-hidden="true" />
              {t('longTail.partner.PartnerDashboard.openReports')}
            </a>
          )}
          <a href="/organizations" className={HEADER_LINK}>
            <Building2 className="h-4 w-4" aria-hidden="true" />
            {t('longTail.partner.PartnerDashboard.manageOrganizations')}
          </a>
        </>
      }
    />
  );

  if (loading) {
    return (
      <div className="space-y-6">
        {header}
        <div className="py-16 text-center" role="status">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('longTail.partner.PartnerDashboard.loading')}</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-6">
        {header}
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
          <p className="text-sm text-destructive">{error}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t('longTail.partner.PartnerDashboard.tryAgain')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {header}

      <div className="grid gap-6 xl:grid-cols-3">
        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs xl:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">{t('longTail.partner.PartnerDashboard.organizations')}</h2>
              <p className="text-sm text-muted-foreground">
                {t('longTail.partner.PartnerDashboard.organizationCount', {
                  filtered: formatNumber(shown.length),
                  total: formatNumber(organizations.length),
                })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-56">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                <input
                  type="search"
                  aria-label={t('longTail.partner.PartnerDashboard.searchOrganizations')}
                  placeholder={t('longTail.partner.PartnerDashboard.searchOrganizations')}
                  value={view.search}
                  onChange={(event) => changeView({ search: event.target.value })}
                  className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
              </div>
              <FilterSelect
                label={t('longTail.partner.PartnerDashboard.sortFilterLabel')}
                value={view.sort}
                onChange={(event) => changeView({ sort: event.target.value as PartnerSortKey })}
                className="h-10 w-full max-w-full sm:w-auto"
              >
                <option value="name">{t('longTail.partner.PartnerDashboard.sort.name')}</option>
                <option value="devices">{t('longTail.partner.PartnerDashboard.sort.devices')}</option>
                <option value="securityScore">{t('longTail.partner.PartnerDashboard.sort.securityScore')}</option>
              </FilterSelect>
            </div>
          </div>

          <div className="mt-5 grid gap-4 md:grid-cols-2">
            {shown.map((org) => (
              <div key={org.id} className="min-w-0 rounded-lg border bg-background p-4" data-testid={`partner-organization-${org.id}`}>
                <EntityLink kind="org" id={org.id} name={org.name} className="text-sm font-semibold" />
                <div className="mt-4 grid gap-2">
                  <Fact icon={<Laptop className="h-3.5 w-3.5 shrink-0" />} label={t('longTail.partner.PartnerDashboard.devices')}>
                    {countLink(
                      devicesListHref({ orgId: org.id, cls: 'agent' }),
                      org.deviceCount,
                      t('longTail.partner.PartnerDashboard.showDevices', { name: org.name, shown: formatNumber(org.deviceCount) }),
                    )}
                  </Fact>
                  {/* The name is the link, not the number: the Alerts page also lists alerts
                      of removed devices, which the server leaves out of this number. */}
                  <Fact
                    icon={<AlertTriangle className="h-3.5 w-3.5 shrink-0" />}
                    label={canReadAlerts ? (
                      <a
                        href={`/alerts?orgId=${encodeURIComponent(org.id)}${OPEN_ALERTS_HASH}`}
                        aria-label={t('longTail.partner.PartnerDashboard.showAlerts', { name: org.name })}
                        className={ENTITY_LINK_CLASS}
                      >
                        {t('longTail.partner.PartnerDashboard.openAlerts')}
                      </a>
                    ) : t('longTail.partner.PartnerDashboard.openAlerts')}
                  >
                    {canReadAlerts ? formatNumber(org.alertCount) : alertsUnavailable}
                  </Fact>
                  <Fact icon={<ShieldCheck className="h-3.5 w-3.5 shrink-0" />} label={t('longTail.partner.PartnerDashboard.securityScore')}>
                    {org.securityScore === null
                      ? <MissingValue reason="notReported" />
                      : `${formatNumber(org.securityScore, { maximumFractionDigits: 0 })}/100`}
                  </Fact>
                </div>
              </div>
            ))}
          </div>

          {shown.length === 0 && (
            <div className="mt-6 rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              {organizations.length === 0
                ? t('longTail.partner.PartnerDashboard.noOrganizations')
                : t('longTail.partner.PartnerDashboard.noOrganizationMatches')}
            </div>
          )}
        </div>

        <div className="min-w-0 space-y-6">
          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <h2 className="text-lg font-semibold">{t('longTail.partner.PartnerDashboard.billingSummary')}</h2>
            <p className="text-sm text-muted-foreground">{t('longTail.partner.PartnerDashboard.monthlyRecurringRevenue')}</p>
            <div className="mt-4 overflow-x-auto rounded-lg border">
              <table className="w-full border-collapse text-left text-sm">
                <thead className="bg-muted/40">
                  <tr className="text-xs font-semibold text-muted-foreground">
                    <th scope="col" className="px-3 py-2">{t('labels.organization')}</th>
                    <th scope="col" className="px-3 py-2 text-right">{t('longTail.partner.PartnerDashboard.mrr')}</th>
                  </tr>
                </thead>
                <tbody>
                  {organizations.map((org) => (
                    <tr key={org.id} className="border-t" data-testid={`partner-billing-${org.id}`}>
                      <td className="px-3 py-2"><EntityLink kind="org" id={org.id} name={org.name} /></td>
                      <td
                        className="px-3 py-2 text-right text-sm font-semibold text-foreground"
                        data-testid={`partner-dashboard-mrr-${org.id}`}
                      >
                        {renderByCurrency(org.mrrByCurrency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 flex items-start justify-between text-sm">
              <span className="text-muted-foreground">{t('longTail.partner.PartnerDashboard.totalMrr')}</span>
              <div className="text-right">
                <span className="font-semibold text-foreground" data-testid="partner-dashboard-total-mrr">
                  {renderByCurrency(portfolioByCurrency)}
                </span>
                {/* Reporting-only companion line: it never replaces the
                    segmentation above (multi-currency spec §8). */}
                <ApproximateMoneyLine byCurrency={portfolioByCurrency} testId="partner-dashboard-mrr-approx" />
              </div>
            </div>
          </div>

          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <h2 className="text-lg font-semibold">{t('longTail.partner.PartnerDashboard.portfolioSnapshot')}</h2>
            <p className="text-sm text-muted-foreground">{t('longTail.partner.PartnerDashboard.portfolioScope')}</p>
            <div className="mt-4 grid gap-3">
              <Fact icon={<Building2 className="h-4 w-4" />} label={t('longTail.partner.PartnerDashboard.organizations')}>
                <a href="/organizations" className={ENTITY_LINK_CLASS} data-testid="partner-total-organizations">
                  {formatNumber(organizations.length)}
                </a>
              </Fact>
              <Fact icon={<Laptop className="h-4 w-4" />} label={t('longTail.partner.PartnerDashboard.totalDevices')}>
                <EveryOrganizationLink href={devicesListHref({ cls: 'agent' })} className={ENTITY_LINK_CLASS} testId="partner-total-devices">
                  {formatNumber(totalDevices)}
                </EveryOrganizationLink>
              </Fact>
              <Fact
                icon={<AlertTriangle className="h-4 w-4" />}
                label={canReadAlerts ? (
                  <EveryOrganizationLink href={`/alerts${OPEN_ALERTS_HASH}`} className={ENTITY_LINK_CLASS} testId="partner-total-alerts-link">
                    {t('longTail.partner.PartnerDashboard.openAlerts')}
                  </EveryOrganizationLink>
                ) : t('longTail.partner.PartnerDashboard.openAlerts')}
              >
                <span data-testid="partner-total-alerts">{canReadAlerts ? formatNumber(totalAlerts) : alertsUnavailable}</span>
              </Fact>
            </div>
          </div>
        </div>
      </div>

      <PartnerDevices organizations={organizations} />
    </div>
  );
}
