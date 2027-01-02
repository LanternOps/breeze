import { siteDeviceTickets } from '@/lib/siteLinks';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, FileText, History, ListChecks, Monitor, Network, Printer, Radar, ScanSearch, Ticket } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RecordFacts } from '@/components/shared/record';
import RecordJumpOffs, { type JumpOff } from '@/components/shared/RecordJumpOffs';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { formatAddress } from '@/lib/formatAddress';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import {
  discoveredAssets,
  networkChanges,
  networkMap,
  orgTickets,
  sitePoliciesTab,
} from '@/lib/siteLinks';
import { networkBaselines, siteNetworkMonitoring, sitePrinters } from '@/lib/siteLinks';
import { siteAlerts } from '@/lib/siteLinks';
import { Bell } from 'lucide-react';
import { useOrgStore } from '@/stores/orgStore';
import { useSwitchToOrgFirst } from '@/components/organizations/record/useSwitchToOrgFirst';
import { orgCustomFields } from '@/lib/orgLinks';
import { useSiteNumbers, type SiteNumberId } from './useSiteNumbers';
import type { SiteRecordSite } from './SiteDevicesTab';
import { Package } from 'lucide-react';
import { siteSoftware } from '@/lib/siteLinks';
import { siteAlertsBySeverity, siteDevicesClassTab } from '@/lib/siteLinks';
import { fetchWithAuth } from '@/stores/auth';
import type { SiteSummary } from '@breeze/shared';

/** `loading` and `idle` draw no count; `failed` draws Could not load with Retry on every count. */
type SummaryState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; summary: SiteSummary };

/**
 * The site record's landing tab: the site's facts, read-only (Details owns the
 * editor), the jump-off strip of what the site has a number of (Devices, Policies,
 * tickets, alerts, network, software), and under it plain links to what has none:
 * the organization's tickets and custom fields, and the site's network map.
 */
export default function SiteOverviewTab({ site }: { site: SiteRecordSite }) {
  const { t } = useTranslation(['settings', 'discovery']);
  const claims = useJwtClaims();
  const { can } = usePermissions();
  // The map needs both grants (services/topology/permissionPairs.ts); an entry carries one.
  const canReadTopology = can('topology', 'read');
  const orgName = useOrgStore((s) => s.organizations.find((o) => o.id === site.orgId)?.name);

  const address = formatAddress({
    line1: site.address?.line1,
    line2: site.address?.line2,
    city: site.address?.city,
    region: site.address?.state,
    postalCode: site.address?.postalCode,
    country: site.address?.country,
  });
  const [contactName, contactEmail, contactPhone] = [site.contact?.name, site.contact?.email, site.contact?.phone].map((v) =>
    typeof v === 'string' ? v.trim() : '',
  );
  const notSet = <span className="text-muted-foreground">{t('siteRecord.overview.notSet')}</span>;

  const { numbers, failed, retry } = useSiteNumbers(site, { tickets: can('tickets', 'read'), devices: can('devices', 'read') });
  const switchToOrgFirst = useSwitchToOrgFirst(site.orgId, orgName);

  const [summaryState, setSummaryState] = useState<SummaryState>({ status: 'loading' });
  // Only the newest read may set state: a Retry or a site change can overlap an earlier one.
  const readSeq = useRef(0);
  const loadSummary = useCallback(async () => {
    const seq = ++readSeq.current;
    setSummaryState({ status: 'loading' });
    try {
      // Pinned to the site's organization, like the record's other reads (a partner user's header may show another).
      const res = await fetchWithAuth(`/orgs/sites/${site.id}/summary`, { orgIdOverride: site.orgId });
      if (!res.ok) throw new Error(`summary ${res.status}`);
      const body: unknown = await res.json();
      if (!body || typeof body !== 'object') throw new Error('summary body is not an object');
      if (seq === readSeq.current) setSummaryState({ status: 'ready', summary: body as SiteSummary });
    } catch (err) {
      console.error('[SiteOverviewTab] summary load failed', err);
      if (seq === readSeq.current) setSummaryState({ status: 'failed' });
    }
  }, [site.id, site.orgId]);
  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const entries = useMemo<JumpOff[]>(() => {
    // The lists the summary knows nothing of, each with its own read and its own Retry.
    const numberOf = (id: SiteNumberId, zeroLabel: string): Partial<JumpOff> => {
      if (failed[id]) return { countFailed: true, onRetry: () => retry(id) };
      return numbers[id] === undefined ? {} : { count: numbers[id], zeroLabel };
    };
    // One read feeds every other count. A section absent from a 200 means no permission: no count.
    // A failed read fails every count, each with its own Retry; the link stays.
    const countOf = (pick: (s: SiteSummary) => number | undefined, zeroLabel: string): Partial<JumpOff> => {
      if (summaryState.status === 'failed') return { countFailed: true, onRetry: () => void loadSummary() };
      if (summaryState.status !== 'ready') return {};
      const n = pick(summaryState.summary);
      return typeof n === 'number' ? { count: n, zeroLabel } : {};
    };
    // A breakdown is drawn only for a non-zero part; a failed read draws none (the tile's Retry stands for them).
    const subsOf = (parts: Array<{ id: string; label: string; href: string | null; count: number | undefined }>): JumpOff['subCounts'] =>
      parts.filter((p) => typeof p.count === 'number' && p.count > 0);
    const devices = summaryState.status === 'ready' ? summaryState.summary.devices : undefined;
    const alerts = summaryState.status === 'ready' ? summaryState.summary.alerts : undefined;
    return [
      {
        id: 'devices',
        label: t('siteDetailPage.tabs.devices'),
        // Class `all` is the list's union of the three classes, so the total equals the rows this link opens.
        href: siteDevicesClassTab(site, 'all'),
        icon: <Monitor className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
        ...countOf((x) => (x.devices ? x.devices.agent + x.devices.network + x.devices.manual : undefined), t('siteRecord.overview.noDevices')),
        subCounts: subsOf([
          { id: 'agent', label: t('siteRecord.overview.subAgent'), href: siteDevicesClassTab(site, 'agent'), count: devices?.agent },
          { id: 'network', label: t('siteRecord.overview.subNetwork'), href: siteDevicesClassTab(site, 'network'), count: devices?.network },
          { id: 'manual', label: t('siteRecord.overview.subManual'), href: siteDevicesClassTab(site, 'manual'), count: devices?.manual },
        ]),
      },
      {
        id: 'policies',
        label: t('siteDetailPage.tabs.policies'),
        href: sitePoliciesTab(site.id),
        icon: <FileText className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
        ...countOf((x) => x.policies?.assignedHere, t('siteRecord.overview.noPolicies')),
      },
      {
        // Open tickets on the site's devices (#14528); device-less tickets are not in it.
        id: 'siteDeviceTickets',
        label: t('siteRecord.overview.openDeviceTickets'),
        href: siteDeviceTickets(site.id),
        icon: <Ticket className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'tickets', action: 'read' },
        ...numberOf('siteDeviceTickets', t('siteRecord.overview.noOpenTickets')),
      },
      {
        id: 'alerts',
        label: t('common:longTail.partner.PartnerDashboard.openAlerts'),
        href: siteAlerts(site.id),
        icon: <Bell className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'alerts', action: 'read' },
        ...countOf((x) => x.alerts?.open, t('siteRecord.overview.noOpenAlerts')),
        subCounts: subsOf([
          { id: 'critical', label: t('siteRecord.overview.subCritical'), href: siteAlertsBySeverity(site.id, 'critical'), count: alerts?.critical },
          { id: 'high', label: t('siteRecord.overview.subHigh'), href: siteAlertsBySeverity(site.id, 'high'), count: alerts?.high },
        ]),
      },
      {
        id: 'networkAssets',
        label: t('discovery:discoveryPage.siteJumpOffs.networkAssets'),
        href: discoveredAssets(site.id),
        icon: <Radar className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
        ...countOf((x) => x.discoveredAssets?.total, t('siteRecord.overview.noNetworkAssets')),
      },
      {
        // The Network page.
        id: 'networkMonitoring',
        label: t('common:nav.networkMonitor'),
        href: siteNetworkMonitoring(site.id),
        icon: <Activity className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
        ...numberOf('networkMonitoring', t('siteRecord.overview.noMonitoredAssets')),
      },
      {
        id: 'printers',
        label: t('common:nav.printers'),
        href: sitePrinters(site.id),
        icon: <Printer className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
        ...numberOf('printers', t('siteRecord.overview.noPrinters')),
      },
      {
        id: 'networkBaselines',
        label: t('discovery:discoveryPage.tabs.baselines'),
        href: networkBaselines(site.id),
        icon: <ScanSearch className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
        ...numberOf('networkBaselines', t('siteRecord.overview.noBaselines')),
      },
      {
        id: 'networkChanges',
        // The Changes panel opens on the unacknowledged ones.
        label: t('siteRecord.overview.unacknowledgedChanges'),
        href: networkChanges(site.id),
        icon: <History className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
        ...numberOf('networkChanges', t('siteRecord.overview.noUnacknowledgedChanges')),
      },
      {
        id: 'software',
        label: t('common:nav.softwareInventory'),
        href: siteSoftware(site.id),
        icon: <Package className="h-4 w-4" aria-hidden="true" />,
        // The software inventory router's read gate (requireSoftwareInventoryRead).
        permission: { resource: 'devices', action: 'read' },
        ...numberOf('software', t('siteRecord.overview.noSoftware')),
      },
    ];
  }, [site, t, summaryState, loadSummary, numbers, failed, retry]);

  // Destinations that never have a number here: plain links, not tiles that look as if theirs were missing.
  const links = useMemo<JumpOff[]>(() => {
    // Until the token's scope resolves the tickets destination is unknown; omit
    // it rather than guess a link the user's scope cannot open.
    const ticketsHref =
      claims.status === 'resolved' && claims.claims.scope
        ? orgTickets(site.orgId, claims.claims.scope as 'partner' | 'organization' | 'system')
        : null;
    return [
      {
        id: 'tickets',
        label: orgName ? t('siteRecord.overview.ticketsFor', { orgName }) : t('siteRecord.overview.ticketsForOrg'),
        href: ticketsHref,
        icon: <Ticket className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'tickets', action: 'read' },
      },
      {
        id: 'networkMap',
        label: t('discovery:discoveryPage.siteJumpOffs.networkMap'),
        href: canReadTopology ? networkMap(site.id) : null,
        icon: <Network className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
      },
      {
        // A site has no fields of its own. The page lists every field in reach; its import works on the header's organization.
        id: 'customFields',
        label: t('common:nav.customFields'),
        href: orgCustomFields(site.orgId),
        icon: <ListChecks className="h-4 w-4" aria-hidden="true" />,
        onClick: switchToOrgFirst,
        permission: { resource: 'devices', action: 'read' },
      },
    ];
  }, [claims, site, orgName, canReadTopology, t, switchToOrgFirst]);
  const shownLinks = links.filter((l) => l.href && (!l.permission || can(l.permission.resource, l.permission.action)));

  return (
    <div className="space-y-6">
      <RecordJumpOffs entries={entries} couldNotLoadLabel={t('siteRecord.overview.couldNotLoad')} />
      {shownLinks.length > 0 && (
        <div data-testid="site-overview-links" className="flex flex-wrap gap-x-5 gap-y-1">
          {shownLinks.map((link) => (
            <a
              key={link.id}
              href={link.href ?? undefined}
              data-testid={`record-jump-off-${link.id}`}
              onClick={(event) => {
                link.onClick?.(event);
                claimSamePageHashClick(event);
              }}
              className="inline-flex items-center gap-2 py-1 text-sm font-medium text-primary hover:underline"
            >
              {link.icon}
              {link.label}
            </a>
          ))}
        </div>
      )}
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('siteRecord.overview.factsTitle')}</h2>
        <div className="mt-4">
          <RecordFacts
            testId="site-overview-facts"
            facts={[
              { id: 'address', label: t('siteDetailPage.address.title'), value: address || notSet, testId: 'site-overview-address' },
              { id: 'timezone', label: t('siteForm.fields.timezone'), value: site.timezone || notSet, testId: 'site-overview-timezone' },
              {
                id: 'contact',
                label: t('siteForm.primaryContact'),
                testId: 'site-overview-contact',
                value:
                  contactName || contactEmail || contactPhone ? (
                    <span className="flex flex-col">
                      {contactName && <span>{contactName}</span>}
                      {contactEmail && (
                        <span>
                          <a href={`mailto:${contactEmail}`} className="text-primary hover:underline">{contactEmail}</a>
                        </span>
                      )}
                      {contactPhone && (
                        <span>
                          <a href={`tel:${contactPhone}`} className="text-primary hover:underline">{contactPhone}</a>
                        </span>
                      )}
                    </span>
                  ) : (
                    notSet
                  ),
              },
            ]}
          />
        </div>
      </section>
    </div>
  );
}
