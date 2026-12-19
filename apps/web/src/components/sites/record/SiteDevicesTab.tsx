import { useTranslation } from 'react-i18next';
import { siteDevicesHref } from '../../contracts/deviceCoverageLinks';

export interface SiteRecordSite {
  id: string;
  name: string;
  orgId: string;
  timezone: string;
  status?: string;
  address?: { line1?: string; line2?: string; city?: string; state?: string; postalCode?: string; country?: string } | null;
  contact?: { name?: string; email?: string; phone?: string } | null;
  deviceCount?: number;
}

/** Today's count and "View all" link, moved unchanged from the old site page (W02 mounts the shared list here). */
export default function SiteDevicesTab({ site }: { site: SiteRecordSite }) {
  const { t } = useTranslation('settings');
  // Null for a non-uuid org/site: render no link rather than a broader one that
  // would claim devices the count above does not describe (R2).
  const viewAllHref = siteDevicesHref(site.orgId, site.id);

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <h3 className="text-base font-semibold">{t('siteDetailPage.devices.title')}</h3>
      <p className="mt-2 text-3xl font-bold" data-testid="site-detail-device-count">
        {site.deviceCount ?? 0}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">{t('siteDetailPage.devices.assigned')}</p>
      {viewAllHref && (
        <a
          href={viewAllHref}
          data-testid="site-detail-devices-view-all-link"
          className="mt-4 inline-flex items-center gap-1.5 rounded-sm text-sm text-primary underline underline-offset-2 hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        >
          {t('siteDetailPage.devices.viewAll')}
        </a>
      )}
    </div>
  );
}
