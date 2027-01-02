import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Building2, Loader2, Users } from 'lucide-react';

import { asList } from '@/lib/asList';
import { useGroupExecutionVerdicts } from '@/lib/groupExecutionVerdicts';
import { GroupExecutionNotice } from '../filters/GroupExecutionNotice';
import { useScriptRunGroupPreview } from '@/hooks/useScriptRunGroupPreview';
import { goneGroupIds, MAX_SCRIPT_RUN_GROUPS, MAX_SCRIPT_RUN_TARGETS } from '@/lib/scriptExecute';
import { useJwtClaims } from '@/lib/authScope';
import { AllOrgsBadge } from '../devices/AllOrgsBadge';
import { useOrgScope } from '../../hooks/useOrgScope';
import { fetchWithAuth, getAmbientOrgId, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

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
   * The state of the server's answer. idle: nothing selected. error: it could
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
  groups: ReadonlyArray<{
    id: string;
    name: string;
    orgId: string | null;
    partnerWide: boolean;
    /** Whose group it is, in words. Null where the list needs no owners: all its groups have the same one. */
    ownerLabel: string | null;
  }>;
  /**
   * Of the devices, how many run an OS this script supports. Counted from the
   * member lists, without removed devices. Null when it is not known: a list is
   * not read, or the lists need not hold the devices that the run takes.
   */
  compatibleDevices: number | null;
  /** Of the compatible ones, how many are not online right now. Null together with `compatibleDevices`. */
  offlineCompatible: number | null;
  /** Names of the members read so far, in every state. */
  deviceLabels: ReadonlyMap<string, string>;
  groupNames: ReadonlyMap<string, string>;
  /** The selected groups that are gone: the list, once it is read, does not hold them, or the server refuses them. */
  goneIds: readonly string[];
  /** The `reading` of which everything has answered: list, count and members. Null while one of them is read. */
  settledReading: number | null;
  /** As {@link settledReading}, for the names and the count alone: the lists of the members may still be on their way. */
  countedReading: number | null;
  /** The list or the count could not be read the last time: what is shown can be old. */
  readFailed: boolean;
};

type GroupTargetPickerProps = {
  scriptOsTypes: readonly string[];
  selectedIds: string[];
  onSelectedIdsChange: (ids: string[]) => void;
  onSummaryChange?: (summary: GroupSelectionSummary) => void;
  /**
   * Pin the list to one org (device pages / org switcher). Omitted: every group
   * the caller can see. What was read belongs to one organization: give the
   * picker a new `key`, and clear `selectedIds`, when the organization changes.
   */
  orgId?: string;
  /** Another number reads all of it again. The list stays on screen meanwhile, and when that read fails. */
  reading?: number;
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
  reading = 0,
}: GroupTargetPickerProps) {
  const { t } = useTranslation('scripts');
  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [listState, setListState] = useState<ListState>('loading');
  /** The last `reading` of which the list has answered. */
  const [listAnswer, setListAnswer] = useState<{ reading: number; failed: boolean } | null>(null);
  const listReading = useRef(reading);
  // The list leaves out the partner's own groups only because the header shows one organization.
  const [hiddenByHeader, setHiddenByHeader] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // Bumped by Retry so the membership effect re-runs for groups that failed.
  const [membersReloadKey, setMembersReloadKey] = useState(0);
  const [search, setSearch] = useState('');
  // groupId -> members, or 'error' when that group's member list failed.
  const [members, setMembers] = useState<Record<string, MemberRow[] | 'error'>>({});
  // The members of every selected group, asked for once in each `reading`.
  const requested = useRef(new Set<string>());
  const membersReading = useRef(reading);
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
    const again = listReading.current !== reading;
    listReading.current = reading;
    if (!again) setListState('loading');
    const mayRunOnPartnerGroups = !orgId && partnerScope && canManagePartnerWide;
    const offerPartnerGroups = mayRunOnPartnerGroups && getAmbientOrgId() === null;
    setHiddenByHeader(mayRunOnPartnerGroups && !offerPartnerGroups);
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
        setListAnswer({ reading, failed: false });
      })
      .catch(() => {
        if (cancelled) return;
        setListState((now) => (again && now === 'ready' ? now : 'error'));
        setListAnswer({ reading, failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, partnerScope, canManagePartnerWide, reloadKey, reading]);

  // How many devices a run takes, which groups it skips and the limit: the
  // server's answer, the same one the Device groups page shows.
  const { status: previewStatus, preview, error: previewError, retry: retryPreview } = useScriptRunGroupPreview(selectedIds, { orgId });

  // Membership of every selected group, read once per group. This is what the
  // Groups page shows (dynamic groups: the last materialised evaluation). It
  // gives what the preview does not: names, systems and who is offline.
  useEffect(() => {
    if (membersReading.current !== reading) {
      membersReading.current = reading;
      // A new set: an answer to the reading before is dropped.
      requested.current = new Set();
      setMembers({});
      retryPreview();
    }
    const asked = requested.current;
    for (const id of selectedIds) {
      if (asked.has(id)) continue;
      asked.add(id);
      fetchWithAuth(`/device-groups/${encodeURIComponent(id)}/devices`)
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json();
          const rows = asList(data, 'devices').filter(
            (row): row is MemberRow => !!row && typeof (row as MemberRow).deviceId === 'string',
          );
          if (asked === requested.current) setMembers((prev) => ({ ...prev, [id]: rows }));
        })
        .catch(() => {
          if (asked === requested.current) setMembers((prev) => ({ ...prev, [id]: 'error' }));
        });
    }
  }, [selectedIds, membersReloadKey, reading, retryPreview]);

  const retryCount = useCallback(() => {
    if (previewStatus === 'error') retryPreview();
    // Every failed list, also of a group no longer ticked: it is read when ticked again.
    const failed = Object.keys(members).filter((id) => members[id] === 'error');
    if (failed.length === 0) return;
    for (const id of failed) requested.current.delete(id);
    setMembers((prev) => Object.fromEntries(Object.entries(prev).filter(([, v]) => v !== 'error')));
    setMembersReloadKey((k) => k + 1);
  }, [members, previewStatus, retryPreview]);

  // Whose groups these are. Two customers can use the same name for a group, so
  // as soon as the list does not hold the groups of one owner only, or holds
  // others than those of the organization in the header, every group says it.
  const organizations = useOrgStore((s) => s.organizations);
  const headerScope = useOrgScope();
  const headerOrgId = orgId ? null : headerScope.orgId;
  const organizationIds = new Set(groups.filter((g) => !g.partnerWide).map((g) => g.orgId));
  const orgNameOf = useCallback(
    (id: string | null) => organizations.find((org) => org.id === id)?.name ?? t('scriptFilters.unknownOrganization'),
    [organizations, t],
  );
  const namesOwners = new Set(groups.map((g) => (g.partnerWide ? 'partner' : g.orgId))).size > 1
    || (headerOrgId !== null && groups.some((g) => g.orgId !== headerOrgId));

  const groupNames = useMemo(() => new Map(groups.map((g) => [g.id, g.name])), [groups]);
  const chosenGroups = useMemo(
    () => selectedIds.flatMap((id) => {
      const group = groups.find((g) => g.id === id);
      if (!group) return [];
      const owner = group.partnerWide ? t('devices:partnerGroups.allOrgs') : orgNameOf(group.orgId);
      return [{ id, name: group.name, orgId: group.orgId, partnerWide: group.partnerWide, ownerLabel: namesOwners ? owner : null }];
    }),
    [groups, namesOwners, orgNameOf, selectedIds, t],
  );

  // What the server will do with each selected group, for the notice in its row
  // until the preview has answered.
  const verdicts = useGroupExecutionVerdicts(selectedIds);

  const deviceLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const id of selectedIds) {
      const rows = members[id];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) labels.set(row.deviceId, row.displayName || row.hostname);
    }
    return labels;
  }, [members, selectedIds]);

  // What the member lists add to the server's number. They can be used only when
  // they hold the run's devices: a reviewed group's list also has devices that
  // are not admitted, and any other difference means that a list has other ones.
  const details = useMemo<{ state: 'known'; compatible: number; offline: number } | { state: 'unknown' | 'error' }>(() => {
    if (!preview || preview.groups.some((group) => group.execution.source === 'admissions')) return { state: 'unknown' };
    // A skipped group's members are no part of the run.
    const lists = preview.groups.filter((group) => !group.refused).map((group) => members[group.groupId]);
    if (lists.some((list) => list === 'error')) return { state: 'error' };
    if (lists.some((list) => list === undefined)) return { state: 'unknown' };
    const unique = new Map((lists as MemberRow[][]).flat().map((row) => [row.deviceId, row]));
    if (unique.size !== preview.count) return { state: 'unknown' };
    // The server counts a removed device of a static group; the run leaves it out.
    const compatible = [...unique.values()].filter((row) => row.status !== 'decommissioned' && scriptOsTypes.includes(row.osType));
    return { state: 'known', compatible: compatible.length, offline: compatible.filter((row) => row.status !== 'online').length };
  }, [members, preview, scriptOsTypes]);

  const goneIds = useMemo(() => {
    const refused = goneGroupIds(previewError);
    return selectedIds.filter((id) => (listState === 'ready' && !groupNames.has(id)) || refused.includes(id));
  }, [groupNames, listState, previewError, selectedIds]);
  const counted = listAnswer?.reading === reading && previewStatus !== 'loading';
  const settled = counted && selectedIds.every((id) => members[id] !== undefined);

  const summary = useMemo<GroupSelectionSummary>(() => ({
    status: previewStatus,
    allSkipped: preview !== null && preview.groups.length > 0 && preview.groups.every((group) => group.refused),
    uniqueDevices: preview?.count ?? 0,
    maxTargets: preview?.maxTargets ?? MAX_SCRIPT_RUN_TARGETS,
    overLimit: preview !== null && preview.count > preview.maxTargets,
    compatibleDevices: details.state === 'known' ? details.compatible : null,
    offlineCompatible: details.state === 'known' ? details.offline : null,
    groups: chosenGroups,
    deviceLabels,
    groupNames,
    goneIds,
    settledReading: settled ? reading : null,
    countedReading: counted ? reading : null,
    readFailed: listAnswer?.failed === true || previewStatus === 'error',
  }), [chosenGroups, details, deviceLabels, counted, goneIds, groupNames, listAnswer, preview, previewStatus, reading, settled]);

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

  // The preview decides whether the run can start, so its reasons are the ones shown.
  const previewed = new Map((preview?.groups ?? []).map((group) => [group.groupId, group]));
  // One organization is named once, above its groups.
  const rowsNameOrganization = namesOwners && organizationIds.size > 1;
  const needle = search.trim().toLowerCase();
  const matches = (g: GroupRow) => g.name.toLowerCase().includes(needle)
    || (namesOwners && !g.partnerWide && orgNameOf(g.orgId).toLowerCase().includes(needle))
    || selectedIds.includes(g.id);
  const visible = needle ? groups.filter(matches) : groups;
  const ofOrganizations = visible.filter((g) => !g.partnerWide);
  const [onlyOrganizationId = null] = organizationIds.size === 1 ? organizationIds : [];
  const onlyOrganizationName = organizations.find((org) => org.id === onlyOrganizationId)?.name ?? (namesOwners ? orgNameOf(onlyOrganizationId) : null);
  // The groups of the organization in the header first, those of all organizations last. Nothing is left out.
  const sections = [
    ...(organizationIds.size > 1 && headerOrgId !== null
      ? [
        { id: 'header', title: orgNameOf(headerOrgId), rows: ofOrganizations.filter((g) => g.orgId === headerOrgId) },
        { id: 'others', title: t('scriptExecutionModal.groups.otherOrganizations'), rows: ofOrganizations.filter((g) => g.orgId !== headerOrgId) },
      ]
      : [{ id: 'organizations', title: organizationIds.size === 1 ? onlyOrganizationName : null, rows: ofOrganizations }]),
    { id: 'partner', title: t('common:layout.org.allOrganizations'), rows: visible.filter((g) => g.partnerWide) },
  ].filter((section) => section.rows.length > 0);
  const atGroupLimit = selectedIds.length >= MAX_SCRIPT_RUN_GROUPS;
  const headingId = useId();

  const renderRow = (group: GroupRow) => {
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
            <span className="min-w-0 font-medium wrap-break-word">{group.name}</span>
            {rowsNameOrganization && !group.partnerWide && (
              <span data-testid={`group-org-${group.id}`} className="inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-foreground">
                <Building2 className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 wrap-break-word">{orgNameOf(group.orgId)}</span>
              </span>
            )}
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
          {checked && <GroupExecutionNotice verdict={previewed.get(group.id) ?? verdicts.verdictFor(group.id)} partnerWide={group.partnerWide} className="mt-1" />}
        </div>
      </label>
    );
  };

  return (
    <div className="space-y-3" data-testid="group-target-picker">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('scriptExecutionModal.groups.searchPlaceholder')}
          data-testid="group-search"
          aria-label={t('scriptExecutionModal.groups.searchPlaceholder')}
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
          {sections.map(({ id, title, rows }) => (title === null ? rows.map(renderRow) : (
            <div key={id} role="group" aria-labelledby={`${headingId}-${id}`} data-testid={`group-section-${id}`} className="space-y-1 [&:not(:first-child)]:pt-2">
              <h4 id={`${headingId}-${id}`} className="text-xs font-medium text-muted-foreground wrap-break-word">{title}</h4>
              {rows.map(renderRow)}
            </div>
          )))}
        </div>
      )}

      {listState === 'ready' && hiddenByHeader && (
        <p className="text-xs text-muted-foreground">{t('scriptExecutionModal.groups.allOrganizationsHint')}</p>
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

      {(summary.status === 'error' || details.state === 'error') && (
        <div
          role="alert"
          data-testid="group-summary-error"
          className="flex items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-400"
        >
          <span>
            {summary.status === 'error'
              ? t('scriptExecutionModal.groups.countFailed')
              : t('scriptExecutionModal.groups.detailsFailed')}
          </span>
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
          {summary.compatibleDevices !== null && (
            <p>{t('scriptExecutionModal.groups.summaryCompatible', { count: summary.compatibleDevices })}</p>
          )}
          {summary.offlineCompatible !== null && summary.offlineCompatible > 0 && (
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
