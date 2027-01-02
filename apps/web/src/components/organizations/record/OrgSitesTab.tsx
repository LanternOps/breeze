import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import SiteList from '@/components/settings/SiteList';
import SiteModals from '@/components/settings/SiteModals';
import { siteDevicesHref, siteRemovedDevicesHref } from '@/components/contracts/deviceCoverageLinks';
import { useSiteCrud } from '@/components/settings/useSiteCrud';
import { useListFocus } from '@/components/shared/list/useListFocus';
import ReadFailed from '@/components/shared/ReadFailed';
import { usePermissions } from '@/lib/permissions';
import { siteRecordHref } from '@/lib/siteLinks';
import { handleSessionExpired } from '@/stores/auth';

export interface OrgSitesTabProps {
  orgId: string;
  orgName?: string;
  /** A site was created, edited or deleted; the record header re-reads its count (#12294). */
  onSitesChanged?: () => void;
}

/**
 * The organization record's Sites tab (#5075 W02).
 *
 * Shares `useSiteCrud` and `SiteModals` with `OrganizationsPage` — same URLs,
 * same `runAction` behaviour — so a site added here shows up unmodified in
 * the settings list, and vice versa. `useSiteCrud`'s GET carries
 * `orgIdOverride: orgId`, so the list is always the record's own sites
 * regardless of what the OrgSwitcher currently points at.
 */
export default function OrgSitesTab({ orgId, orgName, onSitesChanged }: OrgSitesTabProps) {
  const { t } = useTranslation('settings');
  const { can } = usePermissions();
  const canWrite = can('sites', 'write');
  const canReadDevices = can('devices', 'read');
  const siteCrud = useSiteCrud(orgId, { onUnauthorized: handleSessionExpired, t, onChanged: onSitesChanged });
  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t('siteList.title'));

  useEffect(() => {
    void siteCrud.refresh();
  }, [siteCrud.refresh]);

  return (
    <div data-testid="org-sites-tab" className="space-y-4">
      <div ref={listRef}>
        {/* There before its text, so that the error is read out. */}
        <div role="alert" data-testid="org-sites-alert">
          {/* Without rows to keep, a failed load must not read as "this org has no
              sites": `sitesFailed` is what distinguishes the two here. */}
          {siteCrud.sitesFailed && !siteCrud.sitesListed && (
            <div
              data-testid="org-sites-load-error"
              className="rounded-lg border bg-card p-6 text-sm text-muted-foreground"
            >
              {t('organizationsPage.errors.loadSites')}{' '}
              <button
                type="button"
                onClick={() => void siteCrud.refresh()}
                className="underline hover:text-foreground"
              >
                {t('organizationsPage.actions.tryAgain')}
              </button>
            </div>
          )}
        </div>
        {siteCrud.sitesFailed && siteCrud.sitesListed && (
          <div className="mb-4">
            <ReadFailed
              variant="warning"
              message={t('common:stateParts.error.refreshFailed')}
              onRetry={() => siteCrud.refresh()}
              retrying={siteCrud.sitesLoading}
              testId="org-sites-stale"
              retryTestId="org-sites-stale-retry"
            />
          </div>
        )}
        {siteCrud.sitesListed ? (
          // The rows stay while they are read again after a change, also when that fails.
          <SiteList
            listId="organization.sites"
            hashPrefix="sites"
            sites={siteCrud.sites}
            onAddSite={canWrite ? siteCrud.openAdd : undefined}
            editHref={canWrite ? (site) => siteRecordHref(site.id, 'details') ?? `/sites/${site.id}#details` : undefined}
            onDelete={canWrite ? siteCrud.openDelete : undefined}
            deviceCountHref={(site) => (canReadDevices ? siteDevicesHref(orgId, site.id) : null)}
            removedDevicesHref={(site) => (canReadDevices ? siteRemovedDevicesHref(orgId, site.id) : null)}
          />
        ) : !siteCrud.sitesFailed && (
          <div className="flex items-center justify-center py-8">
            <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
            <span className="ml-3 text-sm text-muted-foreground">{t('organizationsPage.sites.loading')}</span>
          </div>
        )}
      </div>

      <SiteModals
        mode={siteCrud.siteModalMode}
        selectedSite={siteCrud.selectedSite}
        guidingFirstSite={siteCrud.guidingFirstSite}
        orgName={orgName}
        submitting={siteCrud.siteSubmitting}
        lostAdd={siteCrud.lostAdd}
        onSubmit={siteCrud.submit}
        // The list stays usable while a save runs: closing now would let its answer close the next dialog.
        onClose={siteCrud.siteSubmitting ? () => {} : siteCrud.close}
        onConfirmDelete={siteCrud.confirmDelete}
        getSiteFormDefaults={siteCrud.getSiteFormDefaults}
      />
    </div>
  );
}
