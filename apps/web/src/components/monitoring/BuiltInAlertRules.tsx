import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { Switch } from '../pam/ui';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import '../../lib/i18n';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

type BuiltInRule = {
  id: string;
  name: string;
  orgId: string | null;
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
  const [rows, setRows] = useState<BuiltInRule[]>([]);
  const [error, setError] = useState<LoadError | null>(null);
  // Keeps the section on screen, and focus in it, while Retry reads again.
  const [retrying, setRetrying] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);

  // A slower response for a previous org must never overwrite the current one.
  const fetchSeq = useRef(0);

  const fetchRules = useCallback(async () => {
    const seq = ++fetchSeq.current;
    try {
      setError(null);
      const orgQuery = orgId ? `&orgId=${encodeURIComponent(orgId)}` : '';
      const all: BuiltInRule[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const response = await fetchWithAuth(
          `/alerts/rules?limit=${PAGE_LIMIT}&systemManaged=true${orgQuery}${page > 1 ? `&page=${page}` : ''}`,
        );
        if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
        const data = await response.json();
        const batch: BuiltInRule[] = Array.isArray(data?.data) ? data.data : [];
        all.push(...batch);
        const total = Number(data?.pagination?.total ?? 0);
        if (batch.length === 0 || all.length >= total) break;
      }
      if (seq !== fetchSeq.current) return;
      setRows(all.filter((rule) => rule.systemManaged === true));
    } catch (err) {
      if (seq !== fetchSeq.current) return;
      // Never leave another org's rows (with live switches) under the error.
      setRows([]);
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

  const orgName = (id: string | null) => organizations.find((org) => org.id === id)?.name ?? '—';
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
    const next = !rule.isActive;
    setSaving(rule.id);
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
      setRows((prev) => prev.map((row) => (row.id === rule.id ? { ...row, isActive } : row)));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('monitoring:builtInRules.errors.toggle'));
    } finally {
      setSaving(null);
    }
  };

  if (!error && !retrying && rows.length === 0) return null;

  return (
    <div className="space-y-2" data-testid="builtin-alert-rules">
      <div>
        <h2 className="text-sm font-semibold">{t('monitoring:builtInRules.title')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('monitoring:builtInRules.description')}</p>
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
        <div className="overflow-x-auto rounded-md border bg-card shadow-xs">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/40 text-left text-xs font-medium uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-3">{t('monitoring:builtInRules.columns.name')}</th>
                <th className="px-4 py-3">{t('monitoring:builtInRules.columns.organization')}</th>
                <th className="px-4 py-3">{t('monitoring:builtInRules.columns.active')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((rule) => (
                <tr key={rule.id} data-testid={`builtin-alert-rules-row-${rule.id}`}>
                  <td className="px-4 py-3">{label(rule)}</td>
                  <td className="px-4 py-3">{orgName(rule.orgId)}</td>
                  <td className="px-4 py-3">
                    <Switch
                      checked={rule.isActive}
                      onToggle={() => void handleToggle(rule)}
                      disabled={saving === rule.id}
                      testId={`builtin-alert-rules-active-${rule.id}`}
                      ariaLabel={t('monitoring:builtInRules.toggle', { name: label(rule) })}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </StateRegion>
    </div>
  );
}
