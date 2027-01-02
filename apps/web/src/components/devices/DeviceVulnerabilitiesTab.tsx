import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';
import { handleActionError } from '../../lib/runAction';
import { usePermissions } from '../../lib/permissions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { DeviceZoneNote, dayBound, isoToZoneInput, isOtherZone } from './deviceTimezone';
import { useTabFilters } from './useTabFilters';
import { useRecordOrgId } from '@/hooks/useRecordOrg';
import {
  fetchDeviceSoftwareGroups,
  remediateVuln,
  acceptVulnRisk,
  mitigateVuln,
  reopenVuln,
  type DeviceVulnFinding,
  type DeviceVulnStats,
  type SoftwareGroup,
} from '../../lib/api/vulnerabilities';
import { formatNumber } from '@/lib/i18n/format';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';

const SEVERITY_BADGES: Record<string, { label: string; className: string }> = {
  critical: { label: 'critical', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
  high: { label: 'high', className: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300' },
  medium: { label: 'medium', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  low: { label: 'low', className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' },
};

/**
 * `stats.openTotal` is really "count of findings in the CURRENT status
 * filter" — the API computes it from the already-status-filtered rows, not
 * strictly open findings. Label the total tile to match the active filter
 * instead of hardcoding "Open" so switching filters doesn't mislabel it.
 */
const STATUS_TOTAL_LABELS: Record<string, string> = {
  open: 'open',
  all: 'total',
  accepted: 'accepted',
  mitigated: 'mitigated',
  patched: 'patched',
};

const STATUS_BADGES: Record<string, { label: string; className: string }> = {
  open: { label: 'open', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
  accepted: { label: 'accepted', className: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' },
  mitigated: { label: 'mitigated', className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' },
  patched: { label: 'patched', className: 'bg-slate-100 text-slate-700 dark:bg-slate-900/30 dark:text-slate-300' },
};

function StatusBadge({ status }: { status: string }) {
  const { t } = useTranslation('devices');
  const badge = STATUS_BADGES[status?.toLowerCase()] ?? {
    label: status ?? 'unknown',
    className: 'bg-slate-100 text-slate-700 dark:bg-slate-900/30 dark:text-slate-300',
  };
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${badge.className}`}>
      {t(/* i18n-dynamic */ `deviceVulnerabilitiesTab.status.${badge.label}`, { defaultValue: badge.label })}
    </span>
  );
}

function SeverityBadge({ severity }: { severity: string | null }) {
  const { t } = useTranslation('devices');
  const badge = SEVERITY_BADGES[severity?.toLowerCase() ?? ''] ?? {
    label: severity ?? 'unknown',
    className: 'bg-slate-100 text-slate-700 dark:bg-slate-900/30 dark:text-slate-300',
  };
  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${badge.className}`}>
      {t(/* i18n-dynamic */ `deviceVulnerabilitiesTab.severity.${badge.label}`, { defaultValue: badge.label })}
    </span>
  );
}

/** A finding "Remediate" can act on: what the patch-ready number counts. */
const PATCH_READY = (f: DeviceVulnFinding) => f.status === 'open' && f.patchAvailable;
const UNSCORED = (f: DeviceVulnFinding) => !Object.hasOwn(SEVERITY_BADGES, f.severity?.toLowerCase() ?? '');

/** The vulnerability's own record on the Vulnerabilities page. */
function CveLink({ cveId }: { cveId: string }) {
  return <a href={`/vulnerabilities#cves/${encodeURIComponent(cveId)}`} className={ENTITY_LINK_CLASS}>{cveId}</a>;
}

const ACTION_BTN = 'rounded-md border px-2 py-1 text-xs font-medium transition hover:bg-muted/60 disabled:opacity-50';

type ModalState =
  | { kind: 'accept'; id: string; cveId: string }
  | { kind: 'mitigate'; id: string; cveId: string }
  | null;

type DeviceVulnerabilitiesTabProps = {
  deviceId: string;
  timezone?: string;
  /** The device is offline: an installation waits until it reports again. */
  offline?: boolean;
};

/** What the number of a tile counts. The first tile counts all of them and takes the choice back. */
const SHOWS: Partial<Record<keyof DeviceVulnStats, { value: string; of: (f: DeviceVulnFinding) => boolean }>> = {
  critical: { value: 'critical', of: (f) => f.severity?.toLowerCase() === 'critical' },
  high: { value: 'high', of: (f) => f.severity?.toLowerCase() === 'high' },
  medium: { value: 'medium', of: (f) => f.severity?.toLowerCase() === 'medium' },
  low: { value: 'low', of: (f) => f.severity?.toLowerCase() === 'low' },
  unscored: { value: 'unscored', of: UNSCORED },
  kevFindingCount: { value: 'kev', of: (f) => f.knownExploited },
  patchReadyFindingCount: { value: 'patchReady', of: PATCH_READY },
};

const EMPTY_STATS: DeviceVulnStats = {
  openTotal: 0,
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  unscored: 0,
  kevFindingCount: 0,
  patchReadyFindingCount: 0,
};

/** Group a flat array by a derived key, preserving insertion order within each group. */
function groupBy<T>(items: T[], keyFn: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const list = map.get(key);
    if (list) {
      list.push(item);
    } else {
      map.set(key, [item]);
    }
  }
  return map;
}

export function DeviceVulnerabilitiesTab({ deviceId, timezone, offline = false }: DeviceVulnerabilitiesTabProps) {
  const orgId = useRecordOrgId();
  const { t } = useTranslation('devices');
  const [groups, setGroups] = useState<SoftwareGroup[]>([]);
  const [findings, setFindings] = useState<DeviceVulnFinding[]>([]);
  const [stats, setStats] = useState<DeviceVulnStats>(EMPTY_STATS);
  const [notChecked, setNotChecked] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  // What the rows and numbers on screen were read for; those of another device or filter are never shown.
  const [shownFor, setShownFor] = useState<string | null>(null);
  const latestLoad = useRef(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [filters, setFilters] = useTabFilters('vulnerabilities', { vulnStatus: 'open', vulnShow: '' });
  const statusFilter = STATUS_TOTAL_LABELS[filters.vulnStatus] ? filters.vulnStatus : 'open';
  const shows = Object.values(SHOWS).find((s) => s.value === filters.vulnShow);
  // What the open question would install; null = nothing is asked.
  const [asking, setAsking] = useState<{ ids: string[]; what: string; one?: string } | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const { can } = usePermissions();
  // The permissions the routes ask for: remediate, mitigate, and accept or reopen.
  const canRemediate = can('devices', 'execute');
  const canMitigate = can('devices', 'write');
  const canAcceptRisk = can('vulnerabilities', 'accept_risk');

  const question = `${deviceId}|${statusFilter}`;
  const load = useCallback(async () => {
    const id = ++latestLoad.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchDeviceSoftwareGroups(deviceId, { status: statusFilter }, orgId);
      if (id !== latestLoad.current) return;
      setGroups(res.groups);
      setFindings(res.findings);
      setStats(res.stats);
      setNotChecked(res.notChecked ?? []);
      setShownFor(question);
      setLoading(false);
    } catch (err) {
      if (id !== latestLoad.current) return;
      const failure = loadErrorFromThrown(err);
      // Null: the session ended and the auth redirect takes over.
      if (!failure) return;
      setShownFor(null);
      setError(failure);
      setLoading(false);
    }
  }, [deviceId, orgId, statusFilter, question]);
  // An action can end after the filter changed: what it reads again is the question on screen by then.
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    void load();
    // An answer that comes after the question changed is dropped.
    return () => { latestLoad.current += 1; };
  }, [load]);

  const findingsByGroup = useMemo(
    () => groupBy(shows ? findings.filter(shows.of) : findings, (f) => f.groupKey),
    [findings, shows],
  );
  const shownGroups = shows ? groups.filter((g) => findingsByGroup.has(g.groupKey)) : groups;

  const toggleExpanded = useCallback((groupKey: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  }, []);

  const groupPatchReadyIds = useCallback(
    (groupKey: string) =>
      (findingsByGroup.get(groupKey) ?? [])
        .filter(PATCH_READY)
        .map((f) => f.id),
    [findingsByGroup],
  );

  const remediateAsked = async () => {
    if (!asking || bulkBusy) return;
    setBulkBusy(true);
    try {
      await remediateVuln(asking.ids, orgId);
      await loadRef.current();
    } catch (err) {
      handleActionError(err, t('deviceVulnerabilitiesTab.errors.scheduleRemediation'));
    } finally {
      setBulkBusy(false);
      setAsking(null);
    }
  };

  const onReopen = useCallback(async (id: string) => {
    if (busyId) return;
    setBusyId(id);
    try {
      await reopenVuln(id, orgId);
      await loadRef.current();
    } catch (err) {
      handleActionError(err, t('deviceVulnerabilitiesTab.errors.reopen'));
    } finally {
      setBusyId(null);
    }
  }, [busyId, orgId, t]);

  const onSubmitModal = useCallback(async (payload: { reason?: string; acceptedUntil?: string; note?: string }) => {
    if (!modal) return;
    setBusyId(modal.id);
    try {
      if (modal.kind === 'accept') {
        await acceptVulnRisk(modal.id, { reason: payload.reason ?? '', acceptedUntil: payload.acceptedUntil ?? '' }, orgId);
      } else {
        await mitigateVuln(modal.id, { note: payload.note ?? '' }, orgId);
      }
      setModal(null);
      await loadRef.current();
    } catch (err) {
      handleActionError(err, modal.kind === 'accept'
        ? t('deviceVulnerabilitiesTab.errors.acceptRisk')
        : t('deviceVulnerabilitiesTab.errors.mitigate'));
    } finally {
      setBusyId(null);
    }
  }, [modal, orgId, t]);

  const rowActions = useCallback(
    (v: DeviceVulnFinding) => {
      const status = v.status?.toLowerCase();
      if (status === 'accepted' || status === 'mitigated') {
        return (
          <div className="flex flex-wrap justify-end gap-2">
            {canAcceptRisk && (
              <button
                type="button"
                data-testid={`reopen-${v.id}`}
                className={ACTION_BTN}
                disabled={busyId === v.id}
                onClick={() => void onReopen(v.id)}
              >
                {t('deviceVulnerabilitiesTab.actions.reopen')}
              </button>
            )}
          </div>
        );
      }
      if (status === 'patched') {
        return <div className="flex flex-wrap justify-end gap-2" />;
      }
      return (
        <div className="flex flex-wrap justify-end gap-2">
          {canRemediate && <button
            type="button"
            data-testid={`remediate-${v.id}`}
            className={ACTION_BTN}
            disabled={bulkBusy || !v.patchAvailable}
            title={v.patchAvailable ? undefined : t('deviceVulnerabilitiesTab.noPatchAvailable')}
            onClick={() => setAsking({ ids: [v.id], what: v.cveId, one: v.cveId })}
          >
            {t('deviceVulnerabilitiesTab.actions.remediate')}
          </button>}
          {canAcceptRisk && (
            <button
              type="button"
              data-testid={`accept-${v.id}`}
              className={ACTION_BTN}
              disabled={busyId === v.id}
              onClick={() => setModal({ kind: 'accept', id: v.id, cveId: v.cveId })}
            >
              {t('deviceVulnerabilitiesTab.actions.acceptRisk')}
            </button>
          )}
          {canMitigate && <button
            type="button"
            data-testid={`mitigate-${v.id}`}
            className={ACTION_BTN}
            disabled={busyId === v.id}
            onClick={() => setModal({ kind: 'mitigate', id: v.id, cveId: v.cveId })}
          >
            {t('deviceVulnerabilitiesTab.actions.mitigate')}
          </button>}
        </div>
      );
    },
    [busyId, bulkBusy, onReopen, canAcceptRisk, canMitigate, canRemediate, t],
  );

  const isOpenFilter = statusFilter === 'open';

  /**
   * Desktop table for a single group's drill-down findings. Rendered inside
   * `ResponsiveTable` alongside `renderGroupCards` so the 7-column layout
   * (CVE / Severity / Status / CVSS / Risk / KEV / Actions) never silently
   * clips on a phone the way a bare `<table>` does — see the fleet-wide
   * `ResponsiveTable` doc comment. Defined as a plain function (not memoized)
   * since it's invoked once per expanded group during render, not stored.
   */
  const renderGroupTable = useCallback(
    (list: DeviceVulnFinding[]) => (
      <table className="min-w-full divide-y">
        <thead className="bg-muted/40">
          <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <th className="px-4 py-3">{t('deviceVulnerabilitiesTab.table.cve')}</th>
            <th className="px-4 py-3">{t('deviceVulnerabilitiesTab.table.severity')}</th>
            <th className="px-4 py-3">{t('deviceVulnerabilitiesTab.table.status')}</th>
            <th className="px-4 py-3">{t('deviceVulnerabilitiesTab.table.cvss')}</th>
            <th className="px-4 py-3">{t('deviceVulnerabilitiesTab.table.risk')}</th>
            <th className="px-4 py-3">{t('deviceVulnerabilitiesTab.table.kev')}</th>
            <th className="px-4 py-3 text-right">{t('deviceVulnerabilitiesTab.table.actions')}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {list.map((v) => {
            const openFilterAndPatchable = isOpenFilter && v.patchAvailable;
            return (
              <tr key={v.id} data-testid={`vulnerability-row-${v.id}`} className="transition hover:bg-muted/40">
                <td className="px-4 py-3 text-sm font-medium">
                  <CveLink cveId={v.cveId} />
                  {openFilterAndPatchable && (
                    <span
                      data-testid={`patch-available-${v.id}`}
                      className="ml-2 inline-flex items-center rounded-full bg-green-100 px-1.5 py-0.5 text-xs font-medium text-green-700 dark:bg-green-900/30 dark:text-green-300"
                    >
                      {t('deviceVulnerabilitiesTab.patchAvailable')}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-sm"><SeverityBadge severity={v.severity} /></td>
                <td className="px-4 py-3 text-sm"><StatusBadge status={v.status} /></td>
                <td className="px-4 py-3 text-sm tabular-nums">{v.cvssScore === null ? '—' : formatNumber(v.cvssScore, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
                <td className="px-4 py-3 text-sm tabular-nums">{v.riskScore === null ? '—' : Math.round(v.riskScore)}</td>
                <td className="px-4 py-3 text-sm">{v.knownExploited ? t('common:labels.yes') : '—'}</td>
                <td className="px-4 py-3 text-right">{rowActions(v)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    ),
    [isOpenFilter, rowActions, t],
  );

  /** Mobile card fallback for a single group's drill-down findings — mirrors `renderGroupTable`. */
  const renderGroupCards = useCallback(
    (list: DeviceVulnFinding[]) =>
      list.map((v) => {
        const openFilterAndPatchable = isOpenFilter && v.patchAvailable;
        return (
          <DataCard key={v.id}>
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold"><CveLink cveId={v.cveId} /></span>
              <SeverityBadge severity={v.severity} />
            </div>
            <div className="mt-3 space-y-2 border-t pt-3">
              <CardField label={t('deviceVulnerabilitiesTab.table.status')}><StatusBadge status={v.status} /></CardField>
              <CardField label={t('deviceVulnerabilitiesTab.table.cvss')}><span className="text-sm tabular-nums">{v.cvssScore === null ? '—' : formatNumber(v.cvssScore, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</span></CardField>
              <CardField label={t('deviceVulnerabilitiesTab.table.risk')}><span className="text-sm tabular-nums">{v.riskScore === null ? '—' : Math.round(v.riskScore)}</span></CardField>
              <CardField label={t('deviceVulnerabilitiesTab.knownExploited')}><span className="text-sm">{v.knownExploited ? t('common:labels.yes') : t('common:labels.no')}</span></CardField>
              {openFilterAndPatchable && (
                <CardField label={t('deviceVulnerabilitiesTab.patch')}><span className="text-sm text-green-700 dark:text-green-300">{t('deviceVulnerabilitiesTab.available')}</span></CardField>
              )}
            </div>
            <CardActions className="flex flex-wrap justify-end gap-2">{rowActions(v)}</CardActions>
          </DataCard>
        );
      }),
    [isOpenFilter, rowActions, t],
  );

  const current = shownFor === question;

  const statTiles: Array<{ key: keyof DeviceVulnStats; label: string }> = [
    { key: 'openTotal', label: t(/* i18n-dynamic */ `deviceVulnerabilitiesTab.stats.${STATUS_TOTAL_LABELS[statusFilter] ?? 'total'}`) },
    { key: 'critical', label: t('deviceVulnerabilitiesTab.severity.critical') },
    { key: 'high', label: t('deviceVulnerabilitiesTab.severity.high') },
    { key: 'medium', label: t('deviceVulnerabilitiesTab.severity.medium') },
    { key: 'low', label: t('deviceVulnerabilitiesTab.severity.low') },
    { key: 'unscored', label: t('deviceVulnerabilitiesTab.stats.unscored') },
    { key: 'kevFindingCount', label: t('deviceVulnerabilitiesTab.stats.kev') },
    { key: 'patchReadyFindingCount', label: t('deviceVulnerabilitiesTab.stats.patchReady') },
  ];

  return (
    <div className="space-y-4">
      {!error && <div data-testid="device-vuln-stats" className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
        {statTiles.map((tile) => (
          <button
            key={tile.key}
            type="button"
            data-testid={`vuln-show-${SHOWS[tile.key]?.value ?? 'all'}`}
            aria-pressed={(SHOWS[tile.key]?.value ?? '') === (shows?.value ?? '')}
            onClick={() => {
              const value = SHOWS[tile.key]?.value ?? '';
              setFilters({ vulnShow: value === shows?.value ? '' : value });
            }}
            className="rounded-md border bg-card px-3 py-2 text-center transition hover:bg-muted/60 aria-pressed:border-primary aria-pressed:bg-primary/5"
          >
            <span className="block text-lg font-semibold tabular-nums">{current ? stats[tile.key] : '—'}</span>
            <span className="block text-xs text-muted-foreground">{tile.label}</span>
          </button>
        ))}
      </div>}

      <div className="flex items-center gap-2">
        <label htmlFor="vulnerability-device-status-filter" className="text-sm text-muted-foreground">
          {t('deviceVulnerabilitiesTab.statusLabel')}
        </label>
        <select
          id="vulnerability-device-status-filter"
          data-testid="vulnerability-device-status-filter"
          value={statusFilter}
          onChange={(e) => setFilters({ vulnStatus: e.target.value })}
          className="rounded-md border bg-background px-2 py-1 text-sm"
        >
          <option value="open">{t('deviceVulnerabilitiesTab.status.open')}</option>
          <option value="accepted">{t('deviceVulnerabilitiesTab.status.accepted')}</option>
          <option value="mitigated">{t('deviceVulnerabilitiesTab.status.mitigated')}</option>
          <option value="patched">{t('deviceVulnerabilitiesTab.status.patched')}</option>
          <option value="all">{t('common:labels.all')}</option>
        </select>
      </div>

      {!error && current && notChecked.length > 0 && (
        <p data-testid="device-vulnerabilities-not-checked" className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
          {t('deviceVulnerabilitiesTab.notChecked', { names: notChecked.join(', ') })}
        </p>
      )}

      <StateRegion label={t('deviceDetails.vulnerabilities')}>
      {error ? (
        <LoadErrorState
          error={error}
          title={t('deviceVulnerabilitiesTab.errors.load')}
          onRetry={() => void load()}
          testId="device-vulnerabilities-error"
        />
      ) : !current ? (
        <LoadingState layout="block" testId="device-vulnerabilities-loading" />
      ) : !loading && groups.length === 0 ? (
        <div data-testid="device-vulnerabilities-empty" className="rounded-md border border-dashed px-4 py-12 text-center text-sm text-muted-foreground">
          {statusFilter === 'open'
            ? t('deviceVulnerabilitiesTab.emptyOpen')
            : statusFilter === 'all'
              ? t('deviceVulnerabilitiesTab.emptyAll')
              : t('deviceVulnerabilitiesTab.emptyStatus', {
                  status: t(/* i18n-dynamic */ `deviceVulnerabilitiesTab.status.${statusFilter}`, { defaultValue: statusFilter }),
                })}
        </div>
      ) : shownGroups.length === 0 ? (
        <div data-testid="device-vulnerabilities-none-shown" className="rounded-md border border-dashed px-4 py-12 text-center text-sm text-muted-foreground">
          <p>{t('deviceVulnerabilitiesTab.noneShown')}</p>
          <button type="button" onClick={() => setFilters({ vulnShow: '' })} className={`mt-3 ${ACTION_BTN}`}>
            {t('deviceVulnerabilitiesTab.showAll')}
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          {shownGroups.map((g) => {
            const groupFindings = findingsByGroup.get(g.groupKey) ?? [];
            const isExpanded = expanded.has(g.groupKey);
            const patchReadyIds = groupPatchReadyIds(g.groupKey);
            return (
              <div key={g.groupKey} data-testid={`vuln-group-${g.groupKey}`} className="rounded-md border bg-card">
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <button
                      type="button"
                      data-testid={`vuln-group-toggle-${g.groupKey}`}
                      aria-expanded={isExpanded}
                      className="rounded-md border px-2 py-1 text-xs font-medium transition hover:bg-muted/60"
                      onClick={() => toggleExpanded(g.groupKey)}
                    >
                      {isExpanded
                        ? t('deviceVulnerabilitiesTab.hideFindings')
                        : t('deviceVulnerabilitiesTab.showFindings')}
                    </button>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{g.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {t('deviceVulnerabilitiesTab.groupSummary', {
                          cves: t('deviceVulnerabilitiesTab.cveCount', { count: shows ? new Set(groupFindings.map((f) => f.cveId)).size : g.cveCount }),
                          findings: t('deviceVulnerabilitiesTab.findingCount', { count: groupFindings.length }),
                          patchReady: shows ? groupFindings.filter(PATCH_READY).length : g.patchReadyFindingCount,
                        })}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <SeverityBadge severity={g.worstSeverity} />
                    {canRemediate && <button
                      type="button"
                      data-testid={`vuln-group-remediate-${g.groupKey}`}
                      className={`${ACTION_BTN} bg-primary text-primary-foreground hover:bg-primary/90`}
                      disabled={patchReadyIds.length === 0 || bulkBusy}
                      title={patchReadyIds.length === 0 ? t('deviceVulnerabilitiesTab.noPatchAvailable') : undefined}
                      onClick={() => setAsking({ ids: patchReadyIds, what: g.name })}
                    >
                      {t('deviceVulnerabilitiesTab.actions.remediateAll')}
                    </button>}
                  </div>
                </div>

                {isExpanded && (
                  <div className="border-t p-3">
                    <ResponsiveTable
                      table={renderGroupTable(groupFindings)}
                      cards={renderGroupCards(groupFindings)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      </StateRegion>

      <ConfirmDialog
        open={asking !== null}
        onClose={() => { if (!bulkBusy) setAsking(null); }}
        onConfirm={() => void remediateAsked()}
        title={t('deviceVulnerabilitiesTab.confirm.title')}
        message={asking && (
          <>
            {asking.one
              ? t('deviceVulnerabilitiesTab.confirm.one', { cve: asking.one })
              : t('deviceVulnerabilitiesTab.confirm.group', { name: asking.what, count: asking.ids.length })}
            {offline && <> {t('recordWords.waitsWhileOffline')}</>}
          </>
        )}
        confirmLabel={t('deviceVulnerabilitiesTab.actions.remediate')}
        variant="warning"
        isLoading={bulkBusy}
        confirmTestId="vuln-remediate-confirm"
      />

      {modal && (
        <VulnActionModal
          timezone={timezone}
          modal={modal}
          busy={busyId === modal.id}
          onCancel={() => setModal(null)}
          onSubmit={onSubmitModal}
        />
      )}
    </div>
  );
}

function VulnActionModal({
  timezone,
  modal,
  busy,
  onCancel,
  onSubmit,
}: {
  timezone: string | undefined;
  modal: NonNullable<ModalState>;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (payload: { reason?: string; acceptedUntil?: string; note?: string }) => void;
}) {
  const { t } = useTranslation('devices');
  const [text, setText] = useState('');
  const [until, setUntil] = useState('');
  const isAccept = modal.kind === 'accept';
  const canSubmit = isAccept ? text.trim().length > 0 && until.length > 0 : text.trim().length > 0;

  const title = isAccept
    ? t('deviceVulnerabilitiesTab.modal.acceptTitle', { cve: modal.cveId })
    : t('deviceVulnerabilitiesTab.modal.mitigateTitle', { cve: modal.cveId });

  return (
    <Dialog open onClose={() => { if (!busy) onCancel(); }} title={title} maxWidth="md" className="p-5">
      <div data-testid="vuln-action-modal">
        <h3 className="text-base font-semibold">{title}</h3>
        <div className="mt-4 space-y-3">
          <label className="block text-sm">
            <span className="text-muted-foreground">
              {isAccept ? t('deviceVulnerabilitiesTab.modal.reason') : t('deviceVulnerabilitiesTab.modal.mitigationNote')}
            </span>
            <textarea
              data-testid="vuln-action-text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={3}
              className="mt-1 w-full rounded-md border bg-background px-2 py-1 text-sm"
            />
          </label>
          {isAccept && (
            <label className="block text-sm">
              <span className="text-muted-foreground">{t('deviceVulnerabilitiesTab.modal.acceptedUntil')}</span>
              <input
                type="date"
                data-testid="vuln-action-until"
                value={until}
                aria-describedby={isOtherZone(timezone) ? 'vuln-action-until-zone' : undefined}
                min={(() => { const d = new Date(); return timezone ? isoToZoneInput(d.toISOString(), timezone).slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })()}
                onChange={(e) => setUntil(e.target.value)}
                className="mt-1 w-full rounded-md border bg-background px-2 py-1 text-sm"
              />
            </label>
          )}
          {isAccept && <DeviceZoneNote zone={timezone} id="vuln-action-until-zone" />}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className={ACTION_BTN} onClick={onCancel} disabled={busy}>
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            data-testid="vuln-action-submit"
            className={`${ACTION_BTN} bg-primary text-primary-foreground hover:bg-primary/90`}
            disabled={!canSubmit || busy}
            onClick={() =>
              onSubmit(
                isAccept
                  ? { reason: text.trim(), acceptedUntil: (timezone && dayBound(until, 'end', timezone)) || new Date(`${until}T00:00:00Z`).toISOString() }
                  : { note: text.trim() },
              )
            }
          >
            {isAccept ? t('deviceVulnerabilitiesTab.actions.acceptRisk') : t('deviceVulnerabilitiesTab.actions.markMitigated')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export default DeviceVulnerabilitiesTab;
