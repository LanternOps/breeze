import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { CATALOG_BY_ID, type CatalogEntry, type InheritanceOrgRowDto, type InheritanceOwnValueDto } from '@breeze/shared';
import '@/lib/i18n';
import { fetchFieldOrgs, type InheritanceBucket } from '@/lib/api/partnerSettingsInheritance';
import { formatNumber } from '@/lib/i18n/format';
import { formatInheritanceValue } from './formatInheritanceValue';
import { useOrgStore } from '@/stores/orgStore';
import { usePermissions } from '@/lib/permissions';
import { EntityLink } from '../../shared/EntityLink';
import { SearchBox } from '../../shared/filter/SearchBox';

const K = 'partnerSettingsPage.inheritance.drill';

type PageState = {
  rows: InheritanceOrgRowDto[];
  nextCursor: string | null;
  /** Of the whole list, for its search. Absent from an older server, which does not search either. */
  total?: number;
  /** `unsearched`: the answer to a search came from a server that does not know it. */
  status: 'loading' | 'ready' | 'error' | 'unsearched';
};

/** Whether the rows can be the whole list up to the next page: no more than there are, none twice, none missing at the end. */
function fits(rows: InheritanceOrgRowDto[], nextCursor: string | null, total: number): boolean {
  if (new Set(rows.map(row => row.orgId)).size !== rows.length) return false;
  return nextCursor ? rows.length < total : rows.length === total;
}

/** Pages of the orgs behind one count; a new field, bucket, search or revision starts over and drops late pages. */
function useFieldOrgs(fieldId: string, bucket: InheritanceBucket, search: string, revision: number) {
  const [state, setState] = useState<PageState>({ rows: [], nextCursor: null, status: 'loading' });
  // Whether the list without a search has more than one page, on a server that can search it.
  // A search to begin with was typed before the list moved between panel and drawer.
  const [searchable, setSearchable] = useState(search !== '');
  const generation = useRef(0);
  const shown = useRef<InheritanceOrgRowDto[]>([]);

  const load = useCallback(async (cursor: string | null, gen: number) => {
    setState(s => ({ ...s, status: 'loading' }));
    try {
      const page = await fetchFieldOrgs(fieldId, cursor, bucket, search);
      if (generation.current !== gen) return;
      if (search && page.total === undefined) {
        // An older server leaves the search out: these are rows of the whole list.
        setState(s => ({ ...s, status: 'unsearched' }));
        return;
      }
      const rows = cursor ? [...shown.current, ...page.rows] : page.rows;
      if (cursor && page.total !== undefined && !fits(rows, page.nextCursor, page.total)) {
        // The list changed between two pages. A first page is never read again for this, so it ends.
        shown.current = [];
        setState({ rows: [], nextCursor: null, status: 'loading' });
        void load(null, ++generation.current);
        return;
      }
      shown.current = rows;
      setState({ rows, nextCursor: page.nextCursor, total: page.total, status: 'ready' });
      if (!cursor && !search) setSearchable(page.nextCursor !== null && page.total !== undefined);
    } catch (err) {
      if (generation.current !== gen) return;
      console.warn(`[partner-settings] drill-down for ${fieldId} (${bucket}) failed`, err);
      setState(s => ({ ...s, status: 'error' }));
    }
  }, [fieldId, bucket, search]);

  useEffect(() => {
    const gen = ++generation.current;
    shown.current = [];
    setState({ rows: [], nextCursor: null, status: 'loading' });
    void load(null, gen);
  }, [load, revision]);

  // A failed first page retries from the start; a failed later page retries that page.
  const retry = useCallback(() => { void load(state.rows.length ? state.nextCursor : null, generation.current); }, [load, state.rows.length, state.nextCursor]);
  const loadMore = useCallback(() => { if (state.nextCursor) void load(state.nextCursor, generation.current); }, [load, state.nextCursor]);

  return { ...state, searchable: searchable || search !== '', retry, loadMore };
}

/** An org's own value as display text: the projection, or Set / Not set. A sealed field is presence-only, always. */
export function ownValueText(entry: CatalogEntry, own: InheritanceOwnValueDto, t: TFunction, locale: string): string {
  if (!entry.secret && own.set && own.value !== undefined) {
    const formatted = formatInheritanceValue(entry, own.value, t, locale);
    if (formatted) return formatted;
  }
  return t(/* i18n-dynamic */ own.set ? `${K}.set` : `${K}.notSet`);
}

export function orgSettingsHref(orgId: string, entry: CatalogEntry): string {
  const base = `/settings/organizations/${encodeURIComponent(orgId)}`;
  return entry.orgSettingsHash ? `${base}#${entry.orgSettingsHash}` : base;
}

/**
 * The orgs behind one count of one field (spec §5.4, §5.7): name (a link to
 * the org's own settings tab), its own value, and whether that value is in
 * effect. Read-only: the org's value is changed from the org's own settings.
 */
export default function InheritanceDrilldown({ fieldId, bucket, search: typed, onSearchChange, revision }: {
  fieldId: string;
  bucket: InheritanceBucket;
  /** As typed. Kept by the page, beside what is chosen: the panel and the drawer show the same list. */
  search: string;
  onSearchChange: (search: string) => void;
  /** Another one reads the list again, for the same search. */
  revision: number;
}) {
  const { t, i18n } = useTranslation(['settings', 'common']);
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const mayOpenChannels = usePermissions().can('alerts', 'read');
  const entry = CATALOG_BY_ID[fieldId];
  const search = typed.trim();
  const { rows, nextCursor, total, searchable, status, retry, loadMore } = useFieldOrgs(fieldId, bucket, search, revision);
  if (!entry) return null;

  return (
    <div data-testid="partner-settings-drilldown" className="space-y-3">
      <p className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `${K}.readOnly`)}</p>
      {searchable && (
        <SearchBox
          framed
          className="sm:w-full"
          value={typed}
          onChange={onSearchChange}
          scope={t('common:longTail.partner.PartnerDashboard.searchOrganizations')}
          maxLength={200}
          testId="partner-settings-drilldown-search"
        />
      )}
      {rows.length > 0 && total !== undefined && rows.length <= total && (
        <p role="status" data-testid="partner-settings-drilldown-shown" className="text-xs text-muted-foreground">
          {t(/* i18n-dynamic */ `${K}.shown`, { shown: formatNumber(rows.length), total: formatNumber(total), count: total })}
        </p>
      )}
      {rows.length > 0 && (
        <ul className="divide-y rounded-md border">
          {rows.map(row => (
            <li key={row.orgId} data-testid={`partner-settings-drilldown-row-${row.orgId}`} className="space-y-1 px-3 py-2 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <a href={orgSettingsHref(row.orgId, entry)} className="min-w-0 truncate font-medium text-primary hover:underline">
                  {row.orgName}
                </a>
                <span className={`text-xs ${row.inEffect ? 'text-foreground' : 'text-muted-foreground'}`}>
                  {t(/* i18n-dynamic */ row.inEffect ? `${K}.inEffect` : `${K}.notInEffect`)}
                </span>
              </div>
              <div className="text-xs text-muted-foreground">
                <span>{t(/* i18n-dynamic */ `${K}.ownValue`)}</span>{' '}
                <span className="text-foreground">{ownValueText(entry, row.ownValue, t, i18n.language)}</span>
              </div>
              {row.channels && row.channels.length > 0 && (
                <ul aria-label={t(/* i18n-dynamic */ `${K}.channels`)} className="space-y-0.5 border-l pl-3 text-xs">
                  {row.channels.map(ch => (
                    <li key={ch.channelId} data-testid={`partner-settings-drilldown-channel-${ch.channelId}`} className="flex justify-between gap-3">
                      {/* That page shows the channels of the organization that is selected, and no others. */}
                      <EntityLink kind="notificationChannel" id={mayOpenChannels && row.orgId === currentOrgId ? ch.channelId : ''} hash={`channel=${encodeURIComponent(ch.channelId)}`} name={ch.name} />
                      <span className="text-muted-foreground">{ownValueText(entry, ch.ownValue, t, i18n.language)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
      {status === 'ready' && rows.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">{t(/* i18n-dynamic */ `${K}.${search ? 'noMatch' : 'empty'}`)}</p>
      )}
      {status === 'loading' && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          {t(/* i18n-dynamic */ `${K}.loading`)}
        </p>
      )}
      {(status === 'error' || status === 'unsearched') && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
          {t(/* i18n-dynamic */ `${K}.${status === 'error' ? 'error' : 'notSearched'}`)}
          <button type="button" onClick={retry} data-testid="partner-settings-drilldown-retry"
            className="rounded-md border px-2 py-1 text-xs font-medium text-foreground hover:bg-muted">
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {status === 'ready' && nextCursor && (
        <button type="button" onClick={loadMore} data-testid="partner-settings-drilldown-more"
          className="w-full rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted">
          {t(/* i18n-dynamic */ `${K}.loadMore`)}
        </button>
      )}
    </div>
  );
}
