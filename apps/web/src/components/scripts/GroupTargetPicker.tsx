import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Users } from 'lucide-react';

import { asList } from '@/lib/asList';
import { useGroupExecutionVerdicts } from '@/lib/groupExecutionVerdicts';
import { GroupExecutionNotice } from '../filters/GroupExecutionNotice';
import { useScriptRunGroupPreview } from '@/hooks/useScriptRunGroupPreview';
import { MAX_SCRIPT_RUN_GROUPS, MAX_SCRIPT_RUN_TARGETS } from '@/lib/scriptExecute';
import { useJwtClaims } from '@/lib/authScope';
import { AllOrgsBadge } from '../devices/AllOrgsBadge';
import { fetchWithAuth, getAmbientOrgId, useAuthStore } from '../../stores/auth';

type GroupRow = {
  id: string;
  name: string;
  type: 'static' | 'dynamic';
  deviceCount: number | null;
  /** A partner-wide group (no owning organization). */
  partnerWide: boolean;
  /** The owning organization; null for a partner-wide group, and when the list does not say. */
  orgId: string | null;
};

type MemberRow = { deviceId: string; hostname: string; displayName?: string | null; status: string; osType: string };

export type GroupSelectionSummary = {
  /**
   * idle: nothing selected. error: the server's number or a member list could
   * not be read. The numbers and `overLimit` say something only when `ready`.
   */
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** The server skips every selected group, so a run would reach no device. */
  allSkipped: boolean;
  /**
   * Distinct devices across the selected groups a run would use (a device in two
   * groups counts once), as the server counts them.
   */
  uniqueDevices: number;
  /** Most devices one run takes. */
  maxTargets: number;
  /** `uniqueDevices` is more than one run takes. */
  overLimit: boolean;
  /** The selected groups with their owners, in the order they were ticked. Known in every state. */
  groups: ReadonlyArray<{ id: string; name: string; orgId: string | null; partnerWide: boolean }>;
  /**
   * Of the devices, how many run an OS this script supports. Counted from the
   * member lists, so never more than `uniqueDevices`.
   */
  compatibleDevices: number;
  /** Of the compatible ones, how many are not online right now. */
  offlineCompatible: number;
  deviceLabels: ReadonlyMap<string, string>;
  groupNames: ReadonlyMap<string, string>;
};

type GroupTargetPickerProps = {
  scriptOsTypes: readonly string[];
  selectedIds: string[];
  onSelectedIdsChange: (ids: string[]) => void;
  onSummaryChange?: (summary: GroupSelectionSummary) => void;
  /** Pin the list to one org (device pages / org switcher). Omitted: every group the caller can see. */
  orgId?: string;
};

type ListState = 'loading' | 'ready' | 'error';

function toGroupRow(raw: unknown): GroupRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.name !== 'string') return null;
  return {
    id: row.id,
    name: row.name,
    type: row.type === 'dynamic' ? 'dynamic' : 'static',
    deviceCount: typeof row.deviceCount === 'number' ? row.deviceCount : null,
    partnerWide: row.ownerScope === 'partner',
    orgId: typeof row.orgId === 'string' ? row.orgId : null,
  };
}

export default function GroupTargetPicker({
  scriptOsTypes,
  selectedIds,
  onSelectedIdsChange,
  onSummaryChange,
  orgId,
}: GroupTargetPickerProps) {
  const { t } = useTranslation('scripts');
  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [listState, setListState] = useState<ListState>('loading');
  const [reloadKey, setReloadKey] = useState(0);
  // Bumped by Retry so the membership effect re-runs for groups that failed.
  const [membersReloadKey, setMembersReloadKey] = useState(0);
  const [search, setSearch] = useState('');
  // groupId -> members, or 'error' when that group's member list failed.
  const [members, setMembers] = useState<Record<string, MemberRow[] | 'error'>>({});
  const requested = useRef(new Set<string>());
  // A partner user with access to every organization may run a script on the
  // partner's own groups across organizations; nobody else may (the server
  // refuses), so only they are offered them. Only in the all-organizations
  // view: with an organization pinned by props or selected in the header
  // (what fetchWithAuth would inject) the list is that organization's groups.
  const jwt = useJwtClaims();
  const partnerScope = jwt.status === 'resolved' && jwt.claims.scope === 'partner';
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide === true);

  useEffect(() => {
    let cancelled = false;
    setListState('loading');
    const offerPartnerGroups = !orgId && partnerScope && canManagePartnerWide && getAmbientOrgId() === null;
    // The partner-wide request carries no orgId, so each row's device count covers every organization.
    const request = orgId
      ? fetchWithAuth(`/device-groups?orgId=${encodeURIComponent(orgId)}`)
      : offerPartnerGroups
        ? fetchWithAuth('/device-groups?ownerScope=all', { skipOrgIdInjection: true })
        : fetchWithAuth('/device-groups');
    request
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (cancelled) return;
        setGroups(asList(data, 'groups').map(toGroupRow).filter((row): row is GroupRow => row !== null));
        setListState('ready');
      })
      .catch(() => {
        if (!cancelled) setListState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, partnerScope, canManagePartnerWide, reloadKey]);

  // Membership of every selected group, read once per group. This is what the
  // Groups page shows (dynamic groups: the last materialised evaluation). It
  // gives what the preview does not: names, systems and who is offline.
  useEffect(() => {
    for (const id of selectedIds) {
      if (requested.current.has(id)) continue;
      requested.current.add(id);
      fetchWithAuth(`/device-groups/${encodeURIComponent(id)}/devices`)
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json();
          const rows = asList(data, 'devices').filter(
            (row): row is MemberRow => !!row && typeof (row as MemberRow).deviceId === 'string',
          );
          setMembers((prev) => ({ ...prev, [id]: rows }));
        })
        .catch(() => {
          setMembers((prev) => ({ ...prev, [id]: 'error' }));
        });
    }
  }, [selectedIds, membersReloadKey]);

  // How many devices a run takes, which groups it skips and the limit: the
  // server's answer, the same one the Device groups page shows.
  const { status: previewStatus, preview, retry: retryPreview } = useScriptRunGroupPreview(selectedIds);

  const retryCount = useCallback(() => {
    if (previewStatus === 'error') retryPreview();
    // Every failed list, also of a group no longer ticked: it is read when ticked again.
    const failed = Object.keys(members).filter((id) => members[id] === 'error');
    if (failed.length === 0) return;
    for (const id of failed) requested.current.delete(id);
    setMembers((prev) => Object.fromEntries(Object.entries(prev).filter(([, v]) => v !== 'error')));
    setMembersReloadKey((k) => k + 1);
  }, [members, previewStatus, retryPreview]);

  const groupNames = useMemo(() => new Map(groups.map((g) => [g.id, g.name])), [groups]);
  const chosenGroups = useMemo(
    () => selectedIds.flatMap((id) => {
      const group = groups.find((g) => g.id === id);
      return group ? [{ id, name: group.name, orgId: group.orgId, partnerWide: group.partnerWide }] : [];
    }),
    [groups, selectedIds],
  );

  // What the server will do with each selected group, for the notice in its row.
  const verdicts = useGroupExecutionVerdicts(selectedIds);

  const summary = useMemo<GroupSelectionSummary>(() => {
    const labels = new Map<string, string>();
    const empty = {
      allSkipped: preview !== null && preview.groups.length > 0 && preview.groups.every((group) => group.refused),
      uniqueDevices: 0,
      maxTargets: preview?.maxTargets ?? MAX_SCRIPT_RUN_TARGETS,
      overLimit: false,
      compatibleDevices: 0,
      offlineCompatible: 0,
      groups: chosenGroups,
      deviceLabels: labels,
      groupNames,
    };
    if (previewStatus === 'idle') return { status: 'idle', ...empty };
    if (previewStatus === 'error') return { status: 'error', ...empty };
    if (!preview) return { status: 'loading', ...empty };
    // A skipped group's members are no part of the run.
    const loaded = preview.groups.filter((group) => !group.refused).map((group) => members[group.groupId]);
    if (loaded.some((entry) => entry === 'error')) return { status: 'error', ...empty };
    if (loaded.some((entry) => entry === undefined)) return { status: 'loading', ...empty };
    const unique = new Map<string, MemberRow>();
    for (const entry of loaded as MemberRow[][]) {
      for (const row of entry) unique.set(row.deviceId, row);
    }
    let compatible = 0;
    let offline = 0;
    for (const row of unique.values()) {
      labels.set(row.deviceId, row.displayName || row.hostname);
      if (scriptOsTypes.includes(row.osType)) {
        compatible += 1;
        if (row.status !== 'online') offline += 1;
      }
    }
    const compatibleDevices = Math.min(compatible, preview.count);
    return {
      ...empty,
      status: 'ready',
      uniqueDevices: preview.count,
      overLimit: preview.count > preview.maxTargets,
      compatibleDevices,
      offlineCompatible: Math.min(offline, compatibleDevices),
    };
  }, [chosenGroups, groupNames, members, preview, previewStatus, scriptOsTypes]);

  const onSummaryRef = useRef(onSummaryChange);
  onSummaryRef.current = onSummaryChange;
  useEffect(() => {
    onSummaryRef.current?.(summary);
  }, [summary]);

  const toggle = (id: string, checked: boolean) => {
    // Belt and braces for the disabled checkbox: never go past the per-run group
    // limit, whatever dispatched the event.
    if (checked && selectedIds.length >= MAX_SCRIPT_RUN_GROUPS) return;
    const next = new Set(selectedIds);
    if (checked) next.add(id);
    else next.delete(id);
    onSelectedIdsChange([...next]);
  };

  // The preview gives the same reasons, for when the verdicts could not be read.
  const previewed = new Map((preview?.groups ?? []).map((group) => [group.groupId, group]));
  const needle = search.trim().toLowerCase();
  const visible = needle ? groups.filter((g) => g.name.toLowerCase().includes(needle) || selectedIds.includes(g.id)) : groups;
  const atGroupLimit = selectedIds.length >= MAX_SCRIPT_RUN_GROUPS;

  return (
    <div className="space-y-3" data-testid="group-target-picker">
      <div className="flex items-center justify-between gap-3">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('scriptExecutionModal.groups.searchPlaceholder')}
          data-testid="group-search"
          className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-72"
        />
        <span className="shrink-0 text-xs text-muted-foreground">
          {t('scriptExecutionModal.groups.selectedCount', { count: selectedIds.length })}
        </span>
      </div>

      {listState === 'loading' && (
        <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('scriptExecutionModal.groups.loading')}
        </p>
      )}

      {listState === 'error' && (
        <div
          role="alert"
          data-testid="group-list-error"
          className="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          <span>{t('scriptExecutionModal.groups.loadFailed')}</span>
          <button type="button" data-testid="group-list-retry" onClick={() => setReloadKey((k) => k + 1)} className="text-xs font-medium underline">
            {t('scriptExecutionModal.groups.retry')}
          </button>
        </div>
      )}

      {listState === 'ready' && groups.length === 0 && (
        <p className="py-4 text-center text-sm text-muted-foreground">{t('scriptExecutionModal.groups.empty')}</p>
      )}

      {listState === 'ready' && groups.length > 0 && (
        <div className="max-h-64 space-y-1 overflow-y-auto">
          {visible.map((group) => {
            const checked = selectedIds.includes(group.id);
            const disabled = !checked && atGroupLimit;
            return (
              <label
                key={group.id}
                className={`flex items-start gap-3 rounded-md border bg-background px-3 py-2 text-sm transition ${
                  disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/40'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={(e) => toggle(group.id, e.target.checked)}
                  data-testid={`group-checkbox-${group.id}`}
                  className="mt-0.5 h-4 w-4 rounded border-muted text-primary focus:ring-primary"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Users className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="font-medium">{group.name}</span>
                    {group.partnerWide && <AllOrgsBadge groupId={group.id} />}
                    {group.type === 'dynamic' && (
                      <span
                        data-testid={`group-dynamic-${group.id}`}
                        className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary"
                      >
                        {t('scriptExecutionModal.groups.dynamic')}
                      </span>
                    )}
                    {group.deviceCount !== null && (
                      <span className="text-xs text-muted-foreground">
                        {t('scriptExecutionModal.groups.deviceCount', { count: group.deviceCount })}
                      </span>
                    )}
                  </div>
                  {checked && <GroupExecutionNotice verdict={verdicts.verdictFor(group.id) ?? previewed.get(group.id)} reviewable={!group.partnerWide} className="mt-1" />}
                </div>
              </label>
            );
          })}
        </div>
      )}

      {atGroupLimit && (
        <p className="text-xs text-muted-foreground">
          {t('scriptExecutionModal.groups.tooManyGroups', { max: MAX_SCRIPT_RUN_GROUPS })}
        </p>
      )}

      {summary.status === 'loading' && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('scriptExecutionModal.groups.countingMembers')}
        </p>
      )}

      {summary.status === 'error' && (
        <div
          role="alert"
          data-testid="group-summary-error"
          className="flex items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-400"
        >
          <span>{t('scriptExecutionModal.groups.countFailed')}</span>
          <button type="button" data-testid="group-summary-retry" onClick={retryCount} className="font-medium underline">
            {t('scriptExecutionModal.groups.retry')}
          </button>
        </div>
      )}

      {summary.status === 'ready' && (
        <div data-testid="group-summary" className="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">
            {t('scriptExecutionModal.groups.summaryUnique', { count: summary.uniqueDevices })}
          </p>
          <p>{t('scriptExecutionModal.groups.summaryCompatible', { count: summary.compatibleDevices })}</p>
          {summary.offlineCompatible > 0 && (
            <p>{t('scriptExecutionModal.groups.summaryOffline', { count: summary.offlineCompatible })}</p>
          )}
          {preview !== null && preview.outsideSites > 0 && (
            <p data-testid="group-outside-sites" className="text-warning-ink">
              {t('devices:deviceGroupsPage.scriptRun.outsideSites', { count: preview.outsideSites })}
            </p>
          )}
          <p className="mt-1">{t('scriptExecutionModal.groups.membershipNote')}</p>
        </div>
      )}
    </div>
  );
}
