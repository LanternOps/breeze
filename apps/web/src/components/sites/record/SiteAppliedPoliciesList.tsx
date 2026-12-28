import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CONFIG_FEATURE_TYPES, ERROR_CODES, type ConfigFeatureType, type SiteAppliedPolicies, type SiteAppliedPolicyRow } from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import { siteDevicesMatching } from '@/lib/siteLinks';
import { getDeviceRoleLabel } from '@/lib/deviceRoles';
import { formatNumber, resolvedFormattingLocale } from '@/lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';
import { configFeatureLabel, configTargetLevelLabel } from '@/components/configurationPolicies/configPolicyLabels';
import { groupReference } from '@/components/devices/deviceGroupMenuData';
import { devicesListHref } from '@/components/devices/list/devicesHref';
import { OS_TYPE_LABELS } from '@/components/filters/filterValueLabels';
import { EntityLink } from '@/components/shared/EntityLink';
import { ObjectList, type ListColumn, type ListLoadError } from '@/components/shared/list';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';

const COLUMNS = ['policy', 'level', 'devices', 'features'];

const featureLabel = (type: string): string =>
  (CONFIG_FEATURE_TYPES as readonly string[]).includes(type) ? configFeatureLabel(type as ConfigFeatureType) : type;

const joined = (names: string[]): string =>
  new Intl.ListFormat(resolvedFormattingLocale(), { style: 'long', type: 'conjunction' }).format(names);

/**
 * "Also applies here" on the site record's Policies tab (#14513): the active
 * configuration policies that reach the site from the partner, the organization
 * and device groups. Read-only. It has its own request and its own error, so it
 * and the list of policies assigned at the site can fail apart.
 */
export default function SiteAppliedPoliciesList({ site }: { site: { id: string; orgId: string } }) {
  const { id: siteId, orgId } = site;
  const { t } = useTranslation(['settings', 'policies', 'devices', 'common']);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`

  const [applied, setApplied] = useState<SiteAppliedPolicies | null>(null);
  const [error, setError] = useState<ListLoadError | null>(null);
  // Only the newest read may answer: one for another site, or from before a retry, is dropped.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const read = ++latest.current;
    setApplied(null);
    setError(null);
    const failed = (kind: ListLoadError['kind']) => {
      if (read === latest.current) setError({ kind, message: kind === 'network' ? stableT('settings:siteDetailPage.errors.loadAppliedPolicies') : '' });
    };
    try {
      const res = await fetchWithAuth(`/orgs/sites/${siteId}/applied-policies`);
      const body = await res.json().catch(() => null) as (Partial<SiteAppliedPolicies> & { code?: string }) | null;
      if (!res.ok) {
        console.error('Failed to fetch the policies that apply to the site:', res.status);
        if (res.status === 403) failed('forbidden');
        else failed(body?.code === ERROR_CODES.LIST_QUERY_TIMEOUT ? 'timeout' : 'network');
        return;
      }
      if (!Array.isArray(body?.rows)) throw new Error('unexpected response');
      if (read === latest.current) setApplied(body as SiteAppliedPolicies);
    } catch (err) {
      console.error('Failed to fetch the policies that apply to the site:', err);
      failed('network');
    }
  }, [siteId, stableT]);

  useEffect(() => {
    void load();
    return () => { latest.current += 1; };
  }, [load]);

  const total = applied?.deviceCount ?? 0;
  const columns = useMemo<ListColumn<SiteAppliedPolicyRow>[]>(() => {
    const devicesText = (row: SiteAppliedPolicyRow): string => {
      if (total === 0) return t('settings:siteDetailPage.policies.noDevices');
      const everyDevice = row.level !== 'device_group' && !row.roleFilter && !row.osFilter;
      return everyDevice
        ? t('settings:siteDetailPage.policies.allDevices', { count: total, total: formatNumber(total) })
        : t('settings:siteDetailPage.policies.someDevices', { matching: formatNumber(row.matchingDevices), total: formatNumber(total) });
    };
    const filters = (row: SiteAppliedPolicyRow): string[] =>
      [
        (row.osFilter ?? []).map((os) => OS_TYPE_LABELS[os] ?? os),
        (row.roleFilter ?? []).map((role) => t(/* i18n-dynamic */ `devices:deviceList.roles.${role}`, { defaultValue: getDeviceRoleLabel(role) })),
      ].flatMap((names) => (names.length > 0 ? [t('settings:siteDetailPage.policies.filterOnly', { names: joined(names) })] : []));
    const features = (row: SiteAppliedPolicyRow): string => row.features.map(featureLabel).join(', ');

    return [
      {
        id: 'policy',
        label: t('settings:siteDetailPage.policies.configurationPolicy'),
        cell: (row) => <EntityLink kind="policy" id={row.policy.id} name={row.policy.name} />,
        exportValue: (row) => row.policy.name,
        locked: true,
        card: 'title',
      },
      {
        id: 'level',
        label: t('settings:siteDetailPage.policies.level'),
        cell: (row) => (
          <div>
            <div>{configTargetLevelLabel(row.level)}</div>
            {row.group && (
              <div className="text-xs text-muted-foreground">
                <a
                  href={devicesListHref({ orgId, cls: 'agent', filter: groupReference(row.group.id) })}
                  onClick={(event) => claimSamePageHashClick(event)}
                  className="underline underline-offset-4 decoration-border hover:decoration-current"
                >
                  {row.group.name}
                </a>
              </div>
            )}
          </div>
        ),
        exportValue: (row) => [configTargetLevelLabel(row.level), ...(row.group ? [row.group.name] : [])].join(': '),
        card: 'subtitle',
      },
      {
        id: 'devices',
        label: t('settings:siteDetailPage.policies.devicesHere'),
        cell: (row) => {
          const href = total === 0 ? null : siteDevicesMatching({ id: siteId, orgId }, row);
          return (
            <div>
              {href ? (
                <a href={href} onClick={(event) => claimSamePageHashClick(event)} className="underline underline-offset-4 decoration-border hover:decoration-current">
                  {devicesText(row)}
                </a>
              ) : (
                <span>{devicesText(row)}</span>
              )}
              {filters(row).map((line) => <div key={line} className="text-xs text-muted-foreground">{line}</div>)}
            </div>
          );
        },
        exportValue: (row) => [devicesText(row), ...filters(row)].join('; '),
        card: 'field',
      },
      {
        id: 'features',
        label: t('settings:siteDetailPage.policies.features'),
        cell: features,
        exportValue: features,
        card: 'field',
      },
    ];
  }, [t, total, siteId, orgId]);

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <h2 className="text-lg font-semibold">{t('settings:siteDetailPage.policies.appliedTitle')}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{t('settings:siteDetailPage.policies.appliedHelp')}</p>
      <div className="mt-4">
        <ObjectList<SiteAppliedPolicyRow, unknown>
          listId="sites.applied-policies"
          hashPrefix="applied"
          label={t('settings:siteDetailPage.policies.appliedTitle')}
          object={t('common:stateParts.objects.configurationPolicies')}
          columns={columns}
          defaultColumns={COLUMNS}
          source={{ kind: 'static', rows: applied?.rows ?? [], loading: !applied && !error, error, onRetry: () => void load() }}
          getRowId={(row) => row.assignmentId}
          getRowLabel={(row) => row.policy.name}
          rowSelection={false}
          states={{
            empty: <p className="py-6 text-center text-sm text-muted-foreground">{t('settings:siteDetailPage.policies.appliedEmpty')}</p>,
          }}
          testId="site-applied-policies"
        />
      </div>
    </div>
  );
}
