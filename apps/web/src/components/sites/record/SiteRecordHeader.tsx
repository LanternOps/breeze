import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import type { BreadcrumbItem } from '@/components/layout/Breadcrumbs';
import type { RecordHeaderSpec } from '@/components/shared/record';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import type { SiteRecordSite } from './SiteDevicesTab';

export interface SiteHeaderOptions {
  /** Opens the Details tab. Drawn only with `sites:write`. */
  onEdit?: () => void;
  onSendMessage?: () => void;
  /** Sends the deletion, once the header has asked. Drawn only with `sites:write`. */
  onDelete?: () => Promise<void>;
  /** Selects the Details tab; the unsaved status is a button that calls it. */
  onOpenDetails?: () => void;
  /** The Details draft's save status: "unsaved" on every tab, "saved at" on Details only. */
  saveStatus?: { unsaved: boolean; label: string } | null;
}

/** Why the server would refuse to delete the site, or null. */
function deleteBlockedBy(t: TFunction<'settings'>, site: SiteRecordSite): string | null {
  if (site.deviceCount) return t('settings:organizationsPage.deleteSite.blockedMessage', { name: site.name, count: site.deviceCount });
  if (site.removedDeviceCount) return t('settings:siteList.deleteBlockedByRemoved', { count: site.removedDeviceCount });
  return null;
}

export const SITES_HREF = '/settings/sites';

export function siteBreadcrumbs(t: TFunction<'settings'>, site: SiteRecordSite): BreadcrumbItem[] {
  return [
    { label: t('settings:siteDetailPage.breadcrumbs.settings'), href: '/settings' },
    { label: t('settings:siteDetailPage.breadcrumbs.sites'), href: SITES_HREF, linkLabel: t('settings:siteDetailPage.backToSites') },
    { label: site.name },
  ];
}

/**
 * What the site record's header says (spec 2026-12-19 §4.1). No status: a site
 * has no lifecycle status, so the rule 13 "status" slot is empty by design. The
 * organization's name comes from the org store, which organization users can
 * read, never from the partner-only organization read.
 */
export function siteHeader(
  t: TFunction<'settings'>,
  site: SiteRecordSite,
  { onEdit, onSendMessage, onDelete, onOpenDetails, saveStatus }: SiteHeaderOptions,
): RecordHeaderSpec<SiteRecordSite> {
  return {
    title: site.name,
    scope: { orgId: site.orgId },
    aside: saveStatus ? <SaveStatus {...saveStatus} onOpenDetails={onOpenDetails} /> : null,
    actions: [
      ...(onEdit
        ? [{
            id: 'edit',
            label: t('settings:siteRecord.header.edit'),
            permission: 'sites:write',
            appliesTo: () => true as const,
            run: async () => onEdit(),
            surfaces: ['record' as const],
            primary: true,
            testId: 'site-record-edit',
          }]
        : []),
      // #8968: hidden until the build enables messaging.
      ...(onSendMessage && ENABLE_ENDPOINT_MESSAGING
        ? [{
            id: 'sendMessage',
            label: t('settings:siteDetailPage.actions.sendMessage'),
            permission: 'endpoint_messages:send',
            appliesTo: () => true as const,
            run: async () => onSendMessage(),
            surfaces: ['record' as const],
            // The button in front for a viewer who cannot edit; under More beside Edit.
            primary: true,
            testId: 'site-send-message',
          }]
        : []),
      ...(onDelete
        ? [{
            id: 'delete',
            label: t('settings:organizationsPage.deleteSite.title'),
            permission: 'sites:write',
            appliesTo: (current: SiteRecordSite) => {
              const reason = deleteBlockedBy(t, current);
              return reason === null ? (true as const) : { reason };
            },
            run: onDelete,
            surfaces: ['record' as const],
            confirm: 'destructive' as const,
            confirmation: { message: t('settings:organizationsPage.deleteSite.message', { name: site.name }) },
          }]
        : []),
    ],
  };
}

const STATUS_CLASS = 'flex items-center gap-2 rounded-full border bg-card px-4 py-2 text-xs font-medium';

function SaveStatus({ unsaved, label, onOpenDetails }: { unsaved: boolean; label: string; onOpenDetails?: () => void }): ReactNode {
  const icon = unsaved ? (
    <AlertTriangle aria-hidden="true" className="h-4 w-4 text-amber-500" />
  ) : (
    <CheckCircle2 aria-hidden="true" className="h-4 w-4 text-emerald-500" />
  );
  return unsaved && onOpenDetails ? (
    <button
      type="button"
      data-testid="site-record-save-status"
      onClick={onOpenDetails}
      className={`${STATUS_CLASS} hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring`}
    >
      {icon}
      {label}
    </button>
  ) : (
    <div data-testid="site-record-save-status" className={STATUS_CLASS}>
      {icon}
      {label}
    </div>
  );
}
