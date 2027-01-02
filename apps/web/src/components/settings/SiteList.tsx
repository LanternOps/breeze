import { useCallback, useMemo } from 'react';
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatAddress } from '@/lib/formatAddress';
import { formatNumber } from '@/lib/i18n/format';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { EntityLink } from '../shared/EntityLink';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import { opensPage } from '../shared/list/opensPage';
import type { ListQueryState, ObjectAction } from '../shared/list/types';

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

/** The same digits however their groups are written. */
const phoneDigits = (text: string) => text.replace(/[\s().+/-]/g, '');

/** Everything the search looks in: name, organization (where the list shows it), the whole address and the contact. */
function searchText(site: Site, withOrg: boolean): string {
  const { address, contact } = site;
  const phone = str(contact?.phone);
  return [
    site.name,
    withOrg ? site.orgName : null,
    ...[address?.line1, address?.line2, address?.city, address?.state, address?.postalCode, address?.country].map(str),
    str(contact?.name),
    str(contact?.email),
    phone,
    // A number is found however its groups are written.
    phone && phoneDigits(phone),
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

type SiteListProps = {
  sites: Site[];
  onAddSite?: () => void;
  /** The heading of the list with its Add button. The Sites page has both in its own header. */
  heading?: boolean;
  /** Where the site is edited; absent for a person who may not. */
  editHref?: (site: Site) => string;
  onDelete?: (site: Site) => void;
  /** Adds an Organization column (and makes search match the org name too). */
  showOrgColumn?: boolean;
  /** Links a row's device count; a null href leaves the count as plain text. */
  deviceCountHref?: (site: Site) => string | null;
  /** Links the number of removed devices of a row; null leaves it as plain text. */
  removedDevicesHref?: (site: Site) => string | null;
  /** Links the organization's name to its record, which organization users cannot open. */
  linkOrg?: boolean;
  /** Where the person's columns and sorting are kept. */
  listId: string;
  /** Prefix of the list's keys in the address, for a list inside a record. */
  hashPrefix?: string;
  emptyMessage?: string;
};

const DEFAULT_COLUMNS = ['name', 'organization', 'address', 'contact', 'timezone', 'devices'];
const LINK = 'rounded-sm underline underline-offset-2 hover:no-underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';
const siteId = (site: Site) => site.id;
const siteName = (site: Site) => site.name;

export default function SiteList({
  sites,
  onAddSite,
  heading = true,
  editHref,
  onDelete,
  showOrgColumn = false,
  deviceCountHref,
  removedDevicesHref,
  linkOrg = false,
  listId,
  hashPrefix,
  emptyMessage,
}: SiteListProps): JSX.Element {
  const { t } = useTranslation('settings');

  // The count links to the site's devices when the caller can build that href
  // (R4: an unbuildable one stays plain text, no disabled styling).
  const renderDeviceCount = (site: Site) => {
    const href = deviceCountHref?.(site) ?? null;
    const count = formatNumber(site.deviceCount);
    if (!href) return count;
    return (
      <a href={href} onClick={(event) => claimSamePageHashClick(event)} data-testid={`sites-device-count-link-${site.id}`} className={`text-primary ${LINK}`}>
        {count}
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
          <a href={href} onClick={(event) => claimSamePageHashClick(event)} data-testid={`sites-removed-count-link-${site.id}`} className={LINK}>
            {text}
            <span className="sr-only">, {t('siteList.viewRemovedDevicesAt', { name: site.name })}</span>
          </a>
        ) : (
          text
        )}
      </span>
    );
  };

  const renderContact = (site: Site) => {
    const name = str(site.contact?.name)?.trim();
    const phone = str(site.contact?.phone)?.trim();
    if (!name && !phone) return '—';
    return (
      <span className="flex flex-col">
        {name && <span>{name}</span>}
        {phone && (
          <a href={`tel:${phone}`} data-testid={`site-${site.id}-contact-phone`} className="whitespace-nowrap text-primary hover:underline">
            {phone}
          </a>
        )}
      </span>
    );
  };

  const columns = useMemo<ListColumn<Site>[]>(() => {
    const all: ListColumn<Site>[] = [
      {
        id: 'name',
        label: t('common:labels.name'),
        cell: (site) => <EntityLink kind="site" id={site.id} name={site.name} />,
        sortKey: 'name',
        exportValue: siteName,
        locked: true,
        card: 'title',
      },
      {
        id: 'address',
        label: t('siteList.columns.address'),
        // A smallest width: this is the only column that wraps, so it took the whole squeeze, a word on each line.
        cell: (site) => {
          const address = siteAddressText(site);
          return address ? <span className="block sm:min-w-44">{address}</span> : '—';
        },
        sortKey: 'address',
        exportValue: (site) => siteAddressText(site) || null,
      },
      {
        id: 'contact',
        label: t('siteList.columns.contact'),
        cell: renderContact,
        sortKey: 'contact',
        exportValue: (site) => str(site.contact?.name)?.trim() || str(site.contact?.phone)?.trim() || null,
      },
      {
        id: 'timezone',
        label: t('siteList.columns.timezone'),
        cell: (site) => site.timezone,
        sortKey: 'timezone',
        exportValue: (site) => site.timezone,
      },
      {
        id: 'devices',
        label: t('siteList.columns.devices'),
        cell: (site) => (
          <span className="tabular-nums">
            {renderDeviceCount(site)}
            {renderRemovedCount(site)}
          </span>
        ),
        sortKey: 'devices',
        exportValue: (site) => site.deviceCount,
      },
    ];
    if (showOrgColumn) {
      all.splice(1, 0, {
        id: 'organization',
        label: t('sites.page.organizationColumn'),
        // The largest width of the customer in the list of devices.
        cell: (site) =>
          site.orgName ? (
            <span className="block min-w-0 truncate sm:max-w-[min(20rem,25vw)]" title={site.orgName}>
              {linkOrg && site.orgId ? <EntityLink kind="org" id={site.orgId} name={site.orgName} tone="muted" /> : site.orgName}
            </span>
          ) : '—',
        sortKey: 'organization',
        exportValue: (site) => site.orgName ?? null,
        card: 'subtitle',
      });
    }
    return all;
  }, [t, showOrgColumn, linkOrg, deviceCountHref, removedDevicesHref]);

  const matches = useCallback(
    (site: Site, state: ListQueryState) => {
      const text = searchText(site, showOrgColumn);
      const wanted = state.search.trim().toLowerCase();
      const digits = phoneDigits(wanted);
      return text.includes(wanted) || (/^\d{4,}$/.test(digits) && text.includes(digits));
    },
    [showOrgColumn],
  );
  const source = useMemo<ListSource<Site, never>>(() => ({ kind: 'static', rows: sites, matches }), [sites, matches]);

  // #9022: "Open" stays the action a row shows; Edit and Delete are in its menu.
  const actions = useMemo<ObjectAction<Site, never>[]>(() => {
    const on = (act: (site: Site) => void): ObjectAction<Site, never>['run'] => async (targets) => {
      const site = targets.mode === 'ids' ? sites.find((row) => row.id === targets.ids[0]) : undefined;
      if (site) act(site);
    };
    const all: ObjectAction<Site, never>[] = [
      { id: 'open', label: t('siteList.actions.open'), appliesTo: () => true, ...opensPage<Site, never>((site) => `/sites/${site.id}`), surfaces: ['row'], primary: true },
    ];
    if (editHref) all.push({ id: 'edit', label: t('common:actions.edit'), appliesTo: () => true, ...opensPage<Site, never>(editHref), surfaces: ['row'] });
    if (onDelete) {
      all.push({
        id: 'delete',
        label: t('common:actions.delete'),
        confirm: 'destructive',
        appliesTo: (site) => (site.removedDeviceCount ? { reason: t('siteList.deleteBlockedByRemoved', { count: site.removedDeviceCount }) } : true),
        run: on(onDelete),
        surfaces: ['row'],
      });
    }
    return all;
  }, [t, sites, editHref, onDelete]);

  const list = (
    <ObjectList<Site, never>
      listId={listId}
      hashPrefix={hashPrefix}
      label={t('siteList.title')}
      object={t('common:stateParts.objects.sites')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={source}
      getRowId={siteId}
      getRowLabel={siteName}
      rowSelection={false}
      openRowOnEnter
      actions={actions}
      toolbar={(api) => (
        <SearchBox
          value={api.search}
          onChange={api.setSearch}
          scope={showOrgColumn ? t('siteList.searchWithOrganization') : t('siteList.searchPlaceholder')}
          testId="sites-list-search"
          framed
          className="sm:w-96"
        />
      )}
      states={{ empty: <p className="py-6 text-center text-sm text-muted-foreground">{emptyMessage ?? t('siteList.empty')}</p> }}
      testId="sites-list"
    />
  );
  if (!heading) return list;

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{t('siteList.title')}</h2>
        {onAddSite && (
          <button
            type="button"
            onClick={onAddSite}
            className="flex h-9 items-center justify-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            {t('siteList.actions.add')}
          </button>
        )}
      </div>
      {list}
    </section>
  );
}
