import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { OrgName } from '../scripts/ScriptScope';
import { Switch } from '../shared/Switch';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { EmptyState } from '../shared/EmptyState';
import { StateRegion } from '../shared/states/StateRegion';
import { matchesRule, ruleFilterFields, ruleFilterSupports, severityLabel, severityRank, stateLabel, withoutSort } from './ruleListFilter';
import { useRowWrites } from './useRowWrites';
import '../../lib/i18n';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

type BuiltInRule = {
  id: string;
  name: string;
  orgId: string | null;
  severity?: string;
  isActive: boolean;
  systemManaged?: boolean;
  /** `overrideSettings.source` of a built-in rule (policy-evaluation, …). */
  systemSource?: string | null;
  /** The policy / compliance rule a built-in rule is about, when it has one. */
  systemSubject?: string | null;
};

/** The API caps a page at 100; walk pages so no rule is left unswitchable. */
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;
const DEFAULT_COLUMNS = ['name', 'organization', 'active'];
const NO_RULES: BuiltInRule[] = [];

/**
 * Built-in system alert rules (#7626): patch job failures, reboot pending too
 * long, policy violations. Breeze raises these itself, so they are never
 * converted to monitors (#7206) — and this on/off switch, per organization, is
 * the one control an operator has over them. Hidden until the first such rule
 * exists (they are created the first time their alert fires).
 */
export default function BuiltInAlertRules({ orgId }: { orgId?: string | null }) {
  const { t } = useTranslation(['monitoring', 'common']);
  const organizations = useOrgStore((s) => s.organizations) ?? [];
  const { can } = usePermissions();
  const canWrite = can('alerts', 'write');
  // `of`: the organization the rules were read for. Those of another one are never drawn.
  const [list, setList] = useState<{ of: string | null; rows: BuiltInRule[]; cut: boolean }>({ of: null, rows: NO_RULES, cut: false });
  const shownOrg = orgId ?? null;
  const rows = list.of === shownOrg ? list.rows : NO_RULES;
  const cut = rows.length > 0 && list.cut;
  const [error, setError] = useState<LoadError | null>(null);
  // Keeps the section on screen, and focus in it, while Retry reads again.
  const [retrying, setRetrying] = useState(false);
  const { busy, begin, end } = useRowWrites();

  // A slower response for a previous org must never overwrite the current one.
  const fetchSeq = useRef(0);

  const fetchRules = useCallback(async () => {
    const seq = ++fetchSeq.current;
    try {
      setError(null);
      const orgQuery = orgId ? `&orgId=${encodeURIComponent(orgId)}` : '';
      const all: BuiltInRule[] = [];
      let complete = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const response = await fetchWithAuth(
          `/alerts/rules?limit=${PAGE_LIMIT}&systemManaged=true${orgQuery}${page > 1 ? `&page=${page}` : ''}`,
        );
        if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
        const data = await response.json();
        const batch: BuiltInRule[] = Array.isArray(data?.data) ? data.data : [];
        all.push(...batch);
        const total = Number(data?.pagination?.total ?? 0);
        if (batch.length === 0 || all.length >= total) {
          complete = true;
          break;
        }
      }
      if (seq !== fetchSeq.current) return;
      // A row that moved between two pages arrives twice.
      const unique = [...new Map(all.map((rule) => [rule.id, rule])).values()];
      setList({ of: orgId ?? null, rows: unique.filter((rule) => rule.systemManaged === true), cut: !complete });
    } catch (err) {
      if (seq !== fetchSeq.current) return;
      // Never leave another org's rows (with live switches) under the error.
      setList({ of: orgId ?? null, rows: NO_RULES, cut: false });
      setError(loadErrorFromThrown(err));
    }
  }, [orgId]);

  useEffect(() => {
    void fetchRules();
  }, [fetchRules]);

  const retry = () => {
    setRetrying(true);
    void fetchRules().finally(() => setRetrying(false));
  };

  const orgName = (id: string | null) => organizations.find((org) => org.id === id)?.name;
  // Policy / compliance anchor rules are named `policy-violation:<uuid>` and
  // `config-compliance:<id>:<hash>`; label them by what they are about.
  const label = (rule: BuiltInRule) => {
    if (rule.systemSubject && rule.systemSource === 'policy-evaluation') {
      return t('monitoring:builtInRules.kinds.policyViolation', { subject: rule.systemSubject });
    }
    if (rule.systemSubject && rule.systemSource === 'config-policy-compliance') {
      return t('monitoring:builtInRules.kinds.configCompliance', { subject: rule.systemSubject });
    }
    return rule.name;
  };

  const handleToggle = async (rule: BuiltInRule) => {
    if (!begin(rule.id)) return;
    const next = !rule.isActive;
    try {
      const updated = await runAction<Partial<BuiltInRule>>({
        request: () =>
          fetchWithAuth(`/alerts/rules/${rule.id}/active`, {
            method: 'PATCH',
            body: JSON.stringify({ isActive: next }),
          }),
        errorFallback: t('monitoring:builtInRules.errors.toggle'),
        successMessage: next
          ? t('monitoring:builtInRules.switchedOn', { name: label(rule) })
          : t('monitoring:builtInRules.switchedOff', { name: label(rule) }),
        onUnauthorized: UNAUTHORIZED,
      });
      const isActive = typeof updated?.isActive === 'boolean' ? updated.isActive : next;
      setList((prev) => ({ ...prev, rows: prev.rows.map((row) => (row.id === rule.id ? { ...row, isActive } : row)) }));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('monitoring:builtInRules.errors.toggle'));
    } finally {
      end(rule.id);
    }
  };

  const supports = useMemo(() => ruleFilterSupports(t), [t]);
  const fields = useMemo(() => ruleFilterFields(t), [t]);
  const columns: ListColumn<BuiltInRule>[] = [
    {
      id: 'name', label: t('monitoring:builtInRules.columns.name'), sortKey: 'name', locked: true, card: 'title',
      exportValue: label, cell: (rule) => <span className="[overflow-wrap:anywhere]">{label(rule)}</span>,
    },
    {
      id: 'organization', label: t('monitoring:builtInRules.columns.organization'), sortKey: 'organization',
      available: ({ scope }) => scope === 'all',
      exportValue: (rule) => orgName(rule.orgId) ?? null,
      cell: (rule) => {
        const name = orgName(rule.orgId);
        return rule.orgId && name ? <OrgName orgId={rule.orgId} name={name} /> : '—';
      },
    },
    {
      id: 'severity', label: t('monitoring:list.columns.severity'), sortKey: 'severity',
      exportValue: (rule) => severityRank(rule.severity), cell: (rule) => severityLabel(t, rule.severity),
    },
    {
      id: 'active', label: t('monitoring:builtInRules.columns.active'), sortKey: 'active',
      exportValue: (rule) => (rule.isActive ? 0 : 1),
      cell: (rule) => (canWrite ? (
        <Switch
          checked={rule.isActive}
          onToggle={() => void handleToggle(rule)}
          disabled={busy.has(rule.id)}
          testId={`builtin-alert-rules-active-${rule.id}`}
          ariaLabel={t('monitoring:builtInRules.toggle', { name: label(rule) })}
        />
      ) : stateLabel(t, rule.isActive)),
    },
  ];
  const source: ListSource<BuiltInRule, never> = {
    kind: 'static', rows, whole: true, supports,
    matches: (rule, state) => matchesRule(rule, state, [label(rule), orgName(rule.orgId)]),
  };

  if (!error && !retrying && rows.length === 0) return null;

  return (
    <div className="space-y-2" data-testid="builtin-alert-rules">
      <div>
        <h2 className="text-sm font-semibold">{t('monitoring:builtInRules.title')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('monitoring:builtInRules.description')}</p>
        {cut && <p className="mt-1 text-sm text-warning-ink" data-testid="builtin-alert-rules-cut">{t('monitoring:ruleLists.cut')}</p>}
      </div>

      <StateRegion label={t('monitoring:builtInRules.title')}>
      {error ? (
        <LoadErrorState
          error={error}
          onRetry={retry}
          title={t('monitoring:builtInRules.errors.fetch')}
          size="sm"
          testId="builtin-alert-rules-error"
        />
      ) : rows.length === 0 ? (
        <LoadingState layout="rows" columns={3} rows={2} testId="builtin-alert-rules-loading" />
      ) : (
        <ObjectList<BuiltInRule, never>
          listId="builtin-alert-rules"
          // The Monitors list of the page has the keys without a prefix.
          hashPrefix="builtin"
          label={t('monitoring:builtInRules.title')}
          object={t('monitoring:builtInRules.object')}
          columns={cut ? withoutSort(columns, t('monitoring:ruleLists.sortCut')) : columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={source}
          sourceKey={shownOrg ?? ''}
          sortAllowed={() => !cut}
          getRowId={(rule) => rule.id}
          getRowLabel={label}
          rowSelection={false}
          toolbar={(api) => (
            <FilterBar
              state={api}
              fields={fields}
              supports={supports}
              advanced={false}
              search={{ scope: t('monitoring:builtInRules.searchScope'), wait: false }}
              testId="builtin-rules-filter"
            />
          )}
          states={cut ? { noMatch: <EmptyState title={t('monitoring:ruleLists.noneInPart')} testId="builtin-rules-state-no-match" /> } : undefined}
          testId="builtin-rules"
        />
      )}
      </StateRegion>
    </div>
  );
}
