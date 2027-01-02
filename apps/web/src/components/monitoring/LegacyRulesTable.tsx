import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';
import { usePermissions } from '@/lib/permissions';
import { OrgName } from '../scripts/ScriptScope';
import { CHIP_TONE } from '../shared/chipTones';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { ScopeBadge } from '../shared/ScopeBadge';
import { EmptyState, LoadErrorState } from '../shared/states';
import '../../lib/i18n';
import { fetchAllPages, ListFetchError } from '@/lib/fetchAllPages';
import { matchesRule, ruleFilterFields, ruleFilterSupports, severityLabel, severityRank, stateLabel, withoutSort } from './ruleListFilter';
import { useListLoad, type ListLoadResult } from './useListLoad';
import { useRowWrites } from './useRowWrites';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

type LegacyRule = {
  id: string;
  name: string;
  templateId: string | null;
  templateName?: string | null;
  targetType: string;
  targetId: string | null;
  orgId: string | null;
  partnerId: string | null;
  severity?: string;
  isActive: boolean;
  managedByMonitorId: string | null;
  convertedToMonitorId: string | null;
  /** #7206: built-in system anchor rule; raised by Breeze itself, never converted. */
  systemManaged?: boolean;
};

/** Every rule that needs conversion: the route answers at most 100 (#14905). */
async function loadRules(): Promise<ListLoadResult<LegacyRule>> {
  let truncated = false;
  // #7206: the API excludes monitor-managed and built-in system anchor rules
  // (so its count agrees with this list); the filter below mirrors it.
  const all = await fetchAllPages<LegacyRule>(async (page, limit) => {
    const response = await fetchWithAuth(`/alerts/rules?limit=${limit}&needsConversion=true&page=${page}`);
    if (!response.ok) throw new ListFetchError(response.status, `Alert rules read failed (status ${response.status})`);
    return response.json();
  }, { strictShape: true, onTruncated: () => { truncated = true; } });
  if (all === null) throw new Error('Alert rules response was empty');
  return { data: all.filter((rule) => rule.managedByMonitorId == null && rule.systemManaged !== true), truncated };
}

const TARGETS = ['all', 'org', 'site', 'group', 'device'];
const DEFAULT_COLUMNS = ['name', 'template', 'target', 'owner', 'active'];

export default function LegacyRulesTable({ onConverted }: { onConverted?: () => void }) {
  const { t } = useTranslation(['monitoring', 'common']);
  const organizations = useOrgStore((s) => s.organizations);
  const targetLabel = (type: string) => type === 'site' ? t('common:labels.site') : (TARGETS.includes(type) ? t(/* i18n-dynamic */ `monitoring:legacy.targets.${type}`) : type);
  const { can } = usePermissions();
  const canWrite = can('alerts', 'write');
  const managesPartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide !== false);
  const { data: rows, status, error, truncated, reload } = useListLoad(loadRules);
  const { busy, begin, end } = useRowWrites();
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  const handleConvert = async (rule: LegacyRule) => {
    if (!begin(rule.id)) return;
    setRowErrors((prev) => {
      const next = { ...prev };
      delete next[rule.id];
      return next;
    });
    try {
      const data = await runAction<{ data?: { monitorId?: string } }>({
        request: () => fetchWithAuth(`/monitor-definitions/convert-from-rule/${rule.id}`, { method: 'POST' }),
        errorFallback: t('monitoring:legacy.errors.convert'),
        successMessage: t('monitoring:legacy.converted'),
        onUnauthorized: UNAUTHORIZED,
        friendly: (code) => {
          if (code === 'RULE_NOT_CONVERTIBLE') return t('monitoring:legacy.notConvertible');
          if (code === 'RULE_SYSTEM_MANAGED') return t('monitoring:legacy.systemManaged');
          return undefined;
        },
      });
      onConverted?.();
      const monitorId = data?.data?.monitorId;
      if (monitorId) void navigateTo(`/alerts/monitors/${monitorId}`);
      else reload();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('monitoring:legacy.errors.convert') });
      setRowErrors((prev) => ({
        ...prev,
        [rule.id]: err instanceof Error ? err.message : t('monitoring:legacy.errors.convert'),
      }));
    } finally {
      end(rule.id);
    }
  };

  const orgName = (rule: LegacyRule) => (organizations ?? []).find((org) => org.id === rule.orgId)?.name;
  const supports = useMemo(() => ruleFilterSupports(t), [t]);
  const fields = useMemo(() => ruleFilterFields(t), [t]);
  const columns: ListColumn<LegacyRule>[] = [
    {
      id: 'name', label: t('monitoring:legacy.columns.name'), sortKey: 'name', locked: true, card: 'title',
      exportValue: (rule) => rule.name, cell: (rule) => <span className="break-words">{rule.name}</span>,
    },
    {
      id: 'template', label: t('monitoring:legacy.columns.template'), sortKey: 'template',
      exportValue: (rule) => rule.templateName ?? null, cell: (rule) => rule.templateName ?? '—',
    },
    {
      id: 'target', label: t('monitoring:legacy.columns.target'), sortKey: 'target',
      exportValue: (rule) => targetLabel(rule.targetType), cell: (rule) => targetLabel(rule.targetType),
    },
    {
      id: 'owner', label: t('monitoring:legacy.columns.owner'), sortKey: 'owner',
      exportValue: (rule) => orgName(rule) ?? null,
      cell: (rule) => {
        const name = orgName(rule);
        return rule.orgId && name
          ? <OrgName orgId={rule.orgId} name={name} />
          : <ScopeBadge orgId={rule.orgId} partnerId={rule.partnerId} isSystem={false} />;
      },
    },
    {
      id: 'severity', label: t('monitoring:list.columns.severity'), sortKey: 'severity',
      exportValue: (rule) => severityRank(rule.severity), cell: (rule) => severityLabel(t, rule.severity),
    },
    {
      id: 'active', label: t('monitoring:legacy.columns.active'), sortKey: 'active',
      exportValue: (rule) => (rule.isActive ? 0 : 1), cell: (rule) => stateLabel(t, rule.isActive),
    },
  ];
  const source: ListSource<LegacyRule, never> = {
    kind: 'static', rows, whole: true, supports,
    matches: (rule, state) => matchesRule(rule, state, [rule.name, rule.templateName, orgName(rule)]),
    loading: status === 'loading',
    // Rows of an earlier read stay, with a notice above them.
    error: rows.length === 0 ? error : null,
    onRetry: reload,
  };

  const rowEnd = (rule: LegacyRule) => {
    if (rule.convertedToMonitorId) {
      return (
        <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${CHIP_TONE.success}`}>
          {t('monitoring:legacy.converted')}
        </span>
      );
    }
    if (!canWrite) return null;
    const locked = rule.orgId === null && !managesPartnerWide;
    return (
      <div className="flex flex-col items-end gap-1">
        <button
          type="button"
          data-testid={`legacy-rules-convert-${rule.id}`}
          aria-label={t('monitoring:legacy.convertNamed', { name: rule.name })}
          disabled={locked || busy.has(rule.id)}
          title={locked ? t('monitoring:legacy.partnerWideLocked') : undefined}
          onClick={() => void handleConvert(rule)}
          className="inline-flex h-8 items-center whitespace-nowrap rounded-md border bg-background px-2.5 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          {t('monitoring:legacy.convert')}
        </button>
        {rowErrors[rule.id] && <p role="alert" className="max-w-56 text-right text-xs text-destructive">{rowErrors[rule.id]}</p>}
      </div>
    );
  };

  return (
    <div className="space-y-3" data-testid="legacy-rules-table">
      {error && rows.length > 0 && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={reload}
          testId="legacy-rules-stale"
          retryTestId="legacy-rules-retry"
        />
      )}

      {truncated && (
        <p className="text-sm text-warning-ink" data-testid="legacy-rules-truncated">
          {t('monitoring:legacy.truncated')}
        </p>
      )}

      {/* Of a part, "none" says nothing about the rest; a session that ended goes to the sign-in. */}
      {(rows.length > 0 || (!truncated && (status !== 'error' || error))) && (
        <ObjectList<LegacyRule, never>
          listId="legacy-alert-rules"
          // The Monitors list and the built-in alerts of the page have keys of their own.
          hashPrefix="legacy"
          label={t('monitoring:legacy.title')}
          object={t('monitoring:legacy.object')}
          columns={truncated ? withoutSort(columns, t('monitoring:ruleLists.sortCut')) : columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={source}
          sortAllowed={() => !truncated}
          getRowId={(rule) => rule.id}
          getRowLabel={(rule) => rule.name}
          rowSelection={false}
          renderRowActions={rowEnd}
          toolbar={(api) => (
            <FilterBar
              state={api}
              fields={fields}
              supports={supports}
              advanced={false}
              search={{ scope: t('monitoring:legacy.searchScope'), wait: false }}
              testId="legacy-alert-rules-filter"
            />
          )}
          states={{
            empty: <EmptyState title={t('monitoring:legacy.empty')} testId="legacy-rules-empty" />,
            ...(truncated && { noMatch: <EmptyState title={t('monitoring:ruleLists.noneInPart')} testId="legacy-alert-rules-state-no-match" /> }),
            ...(error && {
              error: <LoadErrorState error={error} onRetry={reload} title={t('monitoring:legacy.errors.fetch')} size="sm" testId="legacy-rules-error" />,
            }),
          }}
          testId="legacy-alert-rules"
        />
      )}
    </div>
  );
}
