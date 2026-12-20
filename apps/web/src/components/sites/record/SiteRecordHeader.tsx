import { AlertTriangle, ArrowLeft, CheckCircle2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Breadcrumbs from '@/components/layout/Breadcrumbs';
import { ScopeBadge } from '@/components/shared/ScopeBadge';
import { entityHref } from '@/components/shared/EntityLink';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useJwtClaims } from '@/lib/authScope';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { usePermissions } from '@/lib/permissions';
import { useOrgStore } from '@/stores/orgStore';
import type { SiteRecordSite } from './SiteDevicesTab';

export interface SiteRecordHeaderProps {
  site: SiteRecordSite;
  /** Opens the Details tab. The Edit button is drawn only with `sites:write`. */
  onEdit?: () => void;
  onSendMessage?: () => void;
  /** Selects the Details tab; the unsaved status is a button that calls it. */
  onOpenDetails?: () => void;
  /** The Details draft's save status: "unsaved" on every tab, "saved at" on Details only. */
  saveStatus?: { unsaved: boolean; label: string } | null;
}

/**
 * Identity header of the site record (spec §4.1). No status chip: a site has no
 * lifecycle status, so the rule 13 "status" slot is empty by design. The
 * organization name comes from the org store, which organization users can
 * read, never from the partner-only organization read.
 */
export default function SiteRecordHeader({ site, onEdit, onOpenDetails, onSendMessage, saveStatus }: SiteRecordHeaderProps) {
  const { t } = useTranslation('settings');
  const { can } = usePermissions();
  const claims = useJwtClaims();
  const scope = useOrgScope();
  const orgName = useOrgStore((s) => s.organizations.find((o) => o.id === site.orgId)?.name);
  const currentOrgName = useOrgStore((s) =>
    s.currentOrgId ? (s.organizations.find((o) => o.id === s.currentOrgId)?.name ?? null) : null,
  );

  const canSendMessage = ENABLE_ENDPOINT_MESSAGING && can('endpoint_messages', 'send'); // #8968: hidden until the build enables messaging
  const canEdit = can('sites', 'write') && !!onEdit;
  // Organization users cannot open the organization record (it refuses them), so
  // for them the badge is plain text, a documented exception (spec §4.1).
  const linksToOrg = claims.status === 'resolved' && claims.claims.scope !== 'organization';

  // The header points at another organization, or at All: say so once. While
  // the scope is loading or failed, nothing is drawn (spec §4.1).
  let scopeLine: string | null = null;
  if (scope.status === 'resolved') {
    if (scope.scope === 'all') {
      scopeLine = t('siteRecord.header.scopeLineAll', { orgName: orgName ?? '' });
    } else if (scope.orgId !== site.orgId) {
      scopeLine = t('siteRecord.header.scopeLine', { currentOrg: currentOrgName ?? '', orgName: orgName ?? '' });
    }
  }

  const badge = (
    <ScopeBadge
      orgId={site.orgId}
      partnerId={null}
      isSystem={false}
      orgName={orgName}
      testId="site-record-scope-badge"
    />
  );

  return (
    <div className="flex flex-col gap-4">
      <Breadcrumbs
        items={[
          { label: t('siteDetailPage.breadcrumbs.settings'), href: '/settings' },
          { label: t('siteDetailPage.breadcrumbs.sites'), href: '/settings/sites' },
          { label: site.name },
        ]}
      />
      <header data-testid="site-record-header" className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-4">
          <a
            href="/settings/sites"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted"
            aria-label={t('siteDetailPage.backToSites')}
          >
            <ArrowLeft className="h-4 w-4" />
          </a>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="truncate text-xl font-semibold tracking-tight">{site.name}</h1>
              {linksToOrg ? (
                <a
                  href={entityHref('org', site.orgId)}
                  data-testid="site-record-org-link"
                  className="rounded-full focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {badge}
                </a>
              ) : (
                badge
              )}
            </div>
            {scopeLine && (
              <p data-testid="site-record-scope-line" className="mt-1 text-sm text-muted-foreground">
                {scopeLine}
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {saveStatus && (saveStatus.unsaved && onOpenDetails ? (
            <button
              type="button"
              data-testid="site-record-save-status"
              onClick={onOpenDetails}
              className="flex items-center gap-2 rounded-full border bg-card px-4 py-2 text-sm hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              <AlertTriangle aria-hidden="true" className="h-4 w-4 text-amber-500" />
              <span className="text-xs font-medium">{saveStatus.label}</span>
            </button>
          ) : (
            <div
              data-testid="site-record-save-status"
              className="flex items-center gap-2 rounded-full border bg-card px-4 py-2 text-sm"
            >
              {saveStatus.unsaved ? (
                <AlertTriangle className="h-4 w-4 text-amber-500" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-emerald-500" />
              )}
              <span className="text-xs font-medium">{saveStatus.label}</span>
            </div>
          ))}
          {canSendMessage && onSendMessage && (
            <button
              type="button"
              data-testid="site-send-message"
              onClick={onSendMessage}
              className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent"
            >
              {t('siteDetailPage.actions.sendMessage')}
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              data-testid="site-record-edit"
              onClick={onEdit}
              className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent"
            >
              {t('siteRecord.header.edit')}
            </button>
          )}
        </div>
      </header>
    </div>
  );
}
