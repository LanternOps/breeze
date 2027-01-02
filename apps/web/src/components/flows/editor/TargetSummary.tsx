import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { DeploymentTargetConfig, FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { asList } from '@/lib/asList';
import { deviceLabelWithHostname } from '@/lib/deviceDisplayLabel';
import { fetchAllPages } from '@/lib/fetchAllPages';
import { sortByDisplayName } from '@/lib/sortByDisplayName';
import { withRequestLimit } from '../../../hooks/requestLimit';
import { useDeviceOptions } from '../../../hooks/useDeviceOptions';
import { useOrgStore } from '../../../stores/orgStore';
import { fetchWithAuth } from '../../../stores/auth';
import { describeFilterConditions } from '../../devices/filterMigration';
import { EntityLink } from '../../shared/EntityLink';
import ReadFailed from '../../shared/ReadFailed';
import { readBody, useRead } from '../../shared/states';

type Named = { id: string; name: string };
interface Owner { orgId?: string; partnerWide: boolean }

const PARTNER_GROUPS_URL = '/device-groups?ownerScope=partner';
const groupsUrl = ({ orgId, partnerWide }: Owner) =>
  partnerWide ? PARTNER_GROUPS_URL : orgId ? `/device-groups?orgId=${encodeURIComponent(orgId)}` : '/device-groups';
async function readGroups(url: string, signal: AbortSignal): Promise<Named[]> {
  // Partner groups span the organizations, so the header's one is not sent along.
  const init = url === PARTNER_GROUPS_URL ? { signal, skipOrgIdInjection: true } : { signal };
  return asList<Named>(await readBody<unknown>(await fetchWithAuth(url, init)), 'groups');
}

const uses = (group: FilterConditionGroup, key: string): boolean =>
  group.conditions.some((entry: FilterCondition | FilterConditionGroup) => ('conditions' in entry ? uses(entry, key) : entry.field === key));

/** The values a filter names for one field. */
const valuesOf = (group: FilterConditionGroup, key: string): string[] =>
  group.conditions.flatMap((entry: FilterCondition | FilterConditionGroup) =>
    'conditions' in entry ? valuesOf(entry, key) : entry.field === key ? [entry.value].flat().filter((v): v is string => typeof v === 'string') : []);
/** The names, and `unknown` for a value the person's list does not hold: its id says nothing. */
const withUnknown = (ids: string[], rows: readonly Named[], unknown: string): Named[] =>
  [...rows, ...ids.filter((id) => !rows.some((row) => row.id === id)).map((id) => ({ id, name: unknown }))];

const LIST = 'max-h-40 space-y-0.5 overflow-y-auto break-words rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** The devices of a flow that is only read, in words: names, never the ids or the document's own text. */
export function TargetSummary({ target, ...owner }: { target: DeploymentTargetConfig } & Owner) {
  const { t } = useTranslation('common');
  return (
    <div className="space-y-1 rounded border bg-muted/40 p-3 text-sm" data-testid="flow-form-target-readonly">
      {target.type === 'devices' && <ChosenDevices ids={[...new Set(target.deviceIds ?? [])]} {...owner} />}
      {target.type === 'groups' && <ChosenGroups ids={[...new Set(target.groupIds ?? [])]} {...owner} />}
      {target.type === 'filter' && target.filter && <ChosenFilter filter={target.filter} {...owner} />}
      {target.type === 'all' && <p>{t('filters.targets.allManaged')}</p>}
    </div>
  );
}

function ChosenDevices({ ids, orgId, partnerWide }: { ids: string[] } & Owner) {
  const { t } = useTranslation('flows');
  const { t: tc } = useTranslation('common');
  const read = useDeviceOptions({ includeIds: ids, orgId, allOrgs: partnerWide, limit: 1, enabled: ids.length > 0 });
  const label = tc('filters.targets.selectedDevices', { count: ids.length });
  const reading = read.state === 'loading' || read.state === 'stale';
  // The endpoint adds a row of its own to the ones that were asked for.
  const named = read.options.filter((device) => ids.includes(device.id));
  const hidden = ids.length - named.length;
  return (
    <>
      <p className="font-medium">{label}</p>
      {reading && <p role="status" className="text-muted-foreground">{tc('states.loading')}</p>}
      {read.state === 'error' && <ReadFailed message={t('flowEditor.form.target.namesFailed')} onRetry={read.retry} testId="flow-form-target-names-failed" />}
      {named.length > 0 && (
        // Focusable, so that a long list scrolls with the keyboard as well.
        <ul className={LIST} tabIndex={0} aria-label={label}>
          {named.map((device) => (
            <li key={device.id}><EntityLink kind="device" id={device.id} name={deviceLabelWithHostname(device.displayName, device.hostname)} /></li>
          ))}
        </ul>
      )}
      {!reading && read.state !== 'error' && hidden > 0 && (
        <p className="text-muted-foreground">{t('flowEditor.form.target.hiddenDevices', { count: hidden })}</p>
      )}
    </>
  );
}

function ChosenGroups({ ids, ...owner }: { ids: string[] } & Owner) {
  const { t } = useTranslation('flows');
  const { t: tc } = useTranslation('common');
  const groups = useRead(ids.length > 0 ? groupsUrl(owner) : null, readGroups);
  const named = (groups.data ?? []).filter((group) => ids.includes(group.id));
  const hidden = ids.length - named.length;
  const label = tc('filters.targets.selectedGroups', { count: ids.length });
  return (
    <>
      <p className="font-medium">{label}</p>
      {groups.loading && <p role="status" className="text-muted-foreground">{tc('states.loading')}</p>}
      {groups.error && <ReadFailed message={t('flowEditor.form.target.namesFailed')} onRetry={groups.reload} testId="flow-form-target-names-failed" />}
      {named.length > 0 && (
        <ul className={LIST} tabIndex={0} aria-label={label}>{named.map((group) => <li key={group.id}>{group.name}</li>)}</ul>
      )}
      {groups.data && hidden > 0 && <p className="text-muted-foreground">{t('flowEditor.form.target.hiddenGroups', { count: hidden })}</p>}
    </>
  );
}

function ChosenFilter({ filter, ...owner }: { filter: FilterConditionGroup } & Owner) {
  const { t } = useTranslation('flows');
  const { t: tc } = useTranslation('common');
  const { t: ts } = useTranslation('scripts');
  const groups = useRead(uses(filter, 'groupId') ? groupsUrl(owner) : null, readGroups);
  const sites = useRead(
    uses(filter, 'siteId') ? (owner.orgId ? `/orgs/sites?organizationId=${encodeURIComponent(owner.orgId)}` : '/orgs/sites') : null,
    async (url, signal) => sortByDisplayName(await fetchAllPages<Named>(
      (page, limit) => withRequestLimit(signal, async (limited) =>
        readBody(await fetchWithAuth(`${url}${url.includes('?') ? '&' : '?'}page=${page}&limit=${limit}`, { signal: limited }))),
      { aliasKeys: ['sites'] },
    ) ?? []),
    { eachRequest: true },
  );
  const organizations = useOrgStore((s) => s.organizations);
  const names = {
    groups: groups.data ?? undefined,
    sites: withUnknown(valuesOf(filter, 'siteId'), sites.data ?? [], tc('filters.value.unknownSite')),
    orgs: withUnknown(valuesOf(filter, 'orgId'), organizations, ts('scriptFilters.unknownOrganization')),
  };
  const label = t('step.fleet.target.filter');
  const retry = () => { if (groups.error) groups.reload(); if (sites.error) sites.reload(); };
  return (
    <>
      <p className="font-medium">{label}</p>
      {groups.loading || sites.loading ? <p role="status" className="text-muted-foreground">{tc('states.loading')}</p>
        : groups.error || sites.error ? <ReadFailed message={t('flowEditor.form.target.namesFailed')} onRetry={retry} testId="flow-form-target-names-failed" />
          : (
            <ul className={LIST} tabIndex={0} aria-label={label}>
              {describeFilterConditions(filter, undefined, names).map((line, i) => <li key={`${i}-${line}`}>{line}</li>)}
            </ul>
          )}
    </>
  );
}
