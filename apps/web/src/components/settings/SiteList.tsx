import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatAddress } from '@/lib/formatAddress';
import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import { EntityLink } from '../shared/EntityLink';
import { NoMatchState } from '../shared/states';

export type Site = {
  id: string;
  name: string;
  timezone: string;
  deviceCount: number;
  /** Decommissioned devices: not in `deviceCount`, but the server refuses to delete a site that has any. */
  removedDeviceCount?: number;
  /** Every `GET /orgs/sites` row carries its org; `orgName` rides along on a
   *  cross-org (no `organizationId`) listing (#9794). */
  orgId?: string;
  orgName?: string | null;
  // jsonb on the wire (untyped); every value is checked before display.
  address?: {
    line1?: unknown;
    line2?: unknown;
    city?: unknown;
    state?: unknown;
    postalCode?: unknown;
    country?: unknown;
  } | null;
  contact?: { name?: unknown; email?: unknown; phone?: unknown } | null;
};

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const siteAddressText = (site: Site): string =>
  formatAddress({
    line1: str(site.address?.line1),
    city: str(site.address?.city),
    region: str(site.address?.state),
  });

/**
 * Below this many sites the list needs neither a count nor a search box: the
 * eye takes in the rows faster than it could type a filter, and the chrome
 * ("1 of 1 sites", an empty search field) read as an unfinished page. Mirrors
 * `OrgSwitcher`'s `SEARCH_THRESHOLD` (shown at `>=`). Exported for the test.
 */
export const SITE_SEARCH_THRESHOLD = 6;

type SiteListProps = {
  sites: Site[];
  onAddSite?: () => void;
  onEdit?: (site: Site) => void;
  onDelete?: (site: Site) => void;
  onSiteClick?: (site: Site) => void;
  // The options below serve the fleet-wide Sites page (#9794). Each is off by
  // default, so the organization record's Sites tab renders unchanged.
  /** Adds an Organization column (and makes search match the org name too). */
  showOrgColumn?: boolean;
  /** Links a row's device count; a null href leaves the count as plain text. */
  deviceCountHref?: (site: Site) => string | null;
  /** Links the number of removed devices of a row; null leaves it as plain text. */
  removedDevicesHref?: (site: Site) => string | null;
  /** Links the organization's name to its record, which organization users cannot open. */
  linkOrg?: boolean;
  /** `data-testid` prefix for desktop rows: `<prefix>-<siteId>`. */
  rowTestIdPrefix?: string;
  addButtonTestId?: string;
  emptyMessage?: string;
};

export default function SiteList({
  sites,
  onAddSite,
  onEdit,
  onDelete,
  onSiteClick,
  showOrgColumn = false,
  deviceCountHref,
  removedDevicesHref,
  linkOrg = false,
  rowTestIdPrefix = 'site-row',
  addButtonTestId,
  emptyMessage,
}: SiteListProps) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const showSearch = sites.length >= SITE_SEARCH_THRESHOLD;
  const emptyText = emptyMessage ?? t('siteList.empty');
  const columnCount = showOrgColumn ? 7 : 6;

  const filteredSites = useMemo(() => {
    // A query typed before the list shrank below the threshold must not keep
    // filtering behind a search box that is no longer on screen.
    const normalizedQuery = showSearch ? query.trim().toLowerCase() : '';

    if (!normalizedQuery) {
      return sites;
    }

    return sites.filter(
      site =>
        site.name.toLowerCase().includes(normalizedQuery) ||
        (showOrgColumn && (site.orgName ?? '').toLowerCase().includes(normalizedQuery)),
    );
  }, [query, sites, showSearch, showOrgColumn]);

  // There are sites, only none that the search finds.
  const noMatch = sites.length > 0 && filteredSites.length === 0;
  const clearSearch = () => {
    setQuery('');
    searchRef.current?.focus();
  };

  const renderOrgName = (site: Site) =>
    linkOrg && site.orgId && site.orgName ? <EntityLink kind="org" id={site.orgId} name={site.orgName} tone="muted" /> : site.orgName || '—';

  // The count links to the site's devices when the caller can build that href
  // (R4: an unbuildable one stays plain text, no disabled styling). The click
  // must not also fire the row's open.
  const renderDeviceCount = (site: Site) => {
    const href = deviceCountHref?.(site) ?? null;
    if (!href) return site.deviceCount;
    return (
      <a
        href={href}
        data-testid={`sites-device-count-link-${site.id}`}
        onClick={(event) => event.stopPropagation()}
        className="rounded-sm text-primary underline underline-offset-2 hover:no-underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      >
        {site.deviceCount}
        {/* The visible number alone is an ambiguous link name; the name still
            starts with it (label-in-name). */}
        <span className="sr-only">, {t('sites.page.viewDevicesAt', { name: site.name })}</span>
      </a>
    );
  };

  // Removed devices keep their site, so they are named where Delete is off for them.
  const renderRemovedCount = (site: Site) => {
    if (!site.removedDeviceCount) return null;
    const text = t('siteList.removedDevices', { count: site.removedDeviceCount });
    const href = removedDevicesHref?.(site) ?? null;
    return (
      <span className="block text-xs text-muted-foreground">
        {href ? (
          <a
            href={href}
            data-testid={`sites-removed-count-link-${site.id}`}
            onClick={(event) => event.stopPropagation()}
            className="rounded-sm underline underline-offset-2 hover:no-underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            {text}
            <span className="sr-only">, {t('siteList.viewRemovedDevicesAt', { name: site.name })}</span>
          </a>
        ) : (
          text
        )}
      </span>
    );
  };

  // Row pieces shared by the desktop table and the mobile cards. With
  // `onSiteClick` the whole row opens the site (like the Devices tab's rows)
  // and "Open" is the keyboard path. The name is a real link, for a new tab,
  // but no second tab stop that does the same thing.
  const renderSiteName = (site: Site) =>
    onSiteClick ? <EntityLink kind="site" id={site.id} name={site.name} tabIndex={-1} /> : site.name;

  const renderAddress = (site: Site) => siteAddressText(site) || '—';

  const renderContact = (site: Site) => {
    const name = str(site.contact?.name)?.trim();
    const phone = str(site.contact?.phone)?.trim();
    if (!name && !phone) return '—';
    return (
      <span className="flex flex-col">
        {name && <span>{name}</span>}
        {phone && (
          <a
            href={`tel:${phone}`}
            data-testid={`site-${site.id}-contact-phone`}
            onClick={(event) => event.stopPropagation()}
            className="text-primary hover:underline"
          >
            {phone}
          </a>
        )}
      </span>
    );
  };

  // #9022: the primary action says what it does ("Open" navigates; "Edit"
  // only when there is nowhere to open), and Delete leaves the row for the
  // overflow menu instead of sitting red at parity with it. The wrapper stops
  // clicks here (including the portalled menu's, which bubble through the
  // React tree) from also firing the row's open.
  //
  // ResponsiveTable mounts both surfaces and hides one with CSS, so the card
  // copy gets its own testids (`site-<id>-card-*`): the desktop ids stay
  // unique for Playwright's strict getByTestId (#10084), matching
  // AccountBoardTable's `org-board-more-*` / `org-board-card-more-*`.
  const renderActions = (site: Site, surface: 'table' | 'card') => {
    const tid = (suffix: string) => (surface === 'table' ? `site-${site.id}-${suffix}` : `site-${site.id}-card-${suffix}`);
    const menuItems: ActionMenuItem[] = [];
    if (onSiteClick && onEdit) {
      menuItems.push({ id: 'edit', label: t('common:actions.edit'), onSelect: () => onEdit(site), testId: tid('edit') });
    }
    if (onDelete) {
      menuItems.push({
        id: 'delete',
        label: t('common:actions.delete'),
        onSelect: () => onDelete(site),
        tone: 'destructive',
        separatorBefore: menuItems.length > 0,
        disabled: Boolean(site.removedDeviceCount),
        description: site.removedDeviceCount ? t('siteList.deleteBlockedByRemoved', { count: site.removedDeviceCount }) : undefined,
        testId: tid('delete'),
      });
    }
    return (
      <div className="flex items-center justify-end gap-1" onClick={(event) => event.stopPropagation()}>
        <button
          type="button"
          data-testid={tid('open')}
          onClick={() => (onSiteClick ? onSiteClick(site) : onEdit?.(site))}
          aria-label={
            onSiteClick
              ? t('siteList.actions.openSite', { name: site.name })
              : t('siteList.actions.editSite', { name: site.name })
          }
          className="inline-flex h-8 items-center rounded-md px-2.5 text-sm font-medium text-primary hover:underline"
        >
          {onSiteClick ? t('siteList.actions.open') : t('common:actions.edit')}
        </button>
        <ActionMenu
          label={t('siteList.actions.rowMenu', { name: site.name })}
          items={menuItems}
          testId={tid('menu')}
          triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
        />
      </div>
    );
  };

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">
            {t('siteList.title')}
          </h2>
          {showSearch && (
            <p className="text-sm text-muted-foreground">
              {t('siteList.count', { filtered: filteredSites.length, total: sites.length })}
            </p>
          )}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {showSearch && (
            <input
              ref={searchRef}
              type="search"
              placeholder={t('siteList.searchPlaceholder')}
              aria-label={t('siteList.searchPlaceholder')}
              value={query}
              onChange={event => setQuery(event.target.value)}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-56"
            />
          )}
          {onAddSite && (
            <button
              type="button"
              onClick={onAddSite}
              data-testid={addButtonTestId}
              className="flex h-9 w-full items-center justify-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 sm:w-auto"
            >
              {t('siteList.actions.add')}
            </button>
          )}
        </div>
      </div>

      <ResponsiveTable
        variant="flat"
        className="mt-6"
        table={
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t('common:labels.name')}</th>
                {showOrgColumn && <th className="px-4 py-3">{t('sites.page.organizationColumn')}</th>}
                <th className="px-4 py-3">{t('siteList.columns.address')}</th>
                <th className="px-4 py-3">{t('siteList.columns.contact')}</th>
                <th className="px-4 py-3">{t('siteList.columns.timezone')}</th>
                <th className="px-4 py-3">{t('siteList.columns.devices')}</th>
                <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {filteredSites.length === 0 ? (
                <tr>
                  <td colSpan={columnCount} className="px-4 py-6 text-center text-sm text-muted-foreground">
                    {noMatch ? <NoMatchState object={t('common:stateParts.objects.sites')} size="sm" onClearFilters={clearSearch} testId="sites-no-match" /> : emptyText}
                  </td>
                </tr>
              ) : (
                filteredSites.map(site => (
                  <tr
                    key={site.id}
                    data-testid={`${rowTestIdPrefix}-${site.id}`}
                    onClick={onSiteClick ? () => onSiteClick(site) : undefined}
                    className={`transition hover:bg-muted/40 ${onSiteClick ? 'cursor-pointer' : ''}`}
                  >
                    <td className="px-4 py-3 text-sm font-medium">{renderSiteName(site)}</td>
                    {showOrgColumn && <td className="px-4 py-3 text-sm">{renderOrgName(site)}</td>}
                    <td className="px-4 py-3 text-sm">{renderAddress(site)}</td>
                    <td className="px-4 py-3 text-sm">{renderContact(site)}</td>
                    <td className="px-4 py-3 text-sm">{site.timezone}</td>
                    <td className="px-4 py-3 text-sm tabular-nums">
                      {renderDeviceCount(site)}
                      {renderRemovedCount(site)}
                    </td>
                    <td className="px-4 py-3 text-right">{renderActions(site, 'table')}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        }
        cards={
          filteredSites.length === 0 ? (
            <DataCard>
              {noMatch ? (
                <NoMatchState object={t('common:stateParts.objects.sites')} size="sm" onClearFilters={clearSearch} testId="sites-card-no-match" />
              ) : (
                <p className="py-2 text-center text-sm text-muted-foreground">{emptyText}</p>
              )}
            </DataCard>
          ) : (
            filteredSites.map(site => (
              <DataCard key={site.id} onClick={onSiteClick ? () => onSiteClick(site) : undefined}>
                <div className="text-sm font-semibold">{renderSiteName(site)}</div>
                <div className="mt-3 space-y-2 border-t pt-3">
                  {showOrgColumn && (
                    <CardField label={t('sites.page.organizationColumn')}>
                      <span className="text-sm">{renderOrgName(site)}</span>
                    </CardField>
                  )}
                  <CardField label={t('siteList.columns.address')}>
                    <span className="text-sm">{renderAddress(site)}</span>
                  </CardField>
                  <CardField label={t('siteList.columns.contact')}>
                    <span className="text-sm">{renderContact(site)}</span>
                  </CardField>
                  <CardField label={t('siteList.columns.timezone')}>
                    <span className="text-sm">{site.timezone}</span>
                  </CardField>
                  <CardField label={t('siteList.columns.devices')}>
                    <span className="text-sm">
                      {renderDeviceCount(site)}
                      {renderRemovedCount(site)}
                    </span>
                  </CardField>
                </div>
                <CardActions>{renderActions(site, 'card')}</CardActions>
              </DataCard>
            ))
          )
        }
      />
    </div>
  );
}
