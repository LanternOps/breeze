import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Monitor, Users, Filter as FilterIcon, Globe, Save } from 'lucide-react';
import type { FilterConditionGroup, DeploymentTargetConfig, DeploymentTargetType } from '@breeze/shared';
import { FilterBuilder } from './FilterBuilder';
import { TARGET_FILTER_FIELDS } from './targetFilterCompleteness';
import { FilterPreview } from './FilterPreview';
import { useFilterPreview } from '../../hooks/useFilterPreview';
import { fetchWithAuth } from '../../stores/auth';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { asList } from '@/lib/asList';
import { useDeviceOptions, type UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';
import { DeviceOptionPicker } from './DeviceOptionPicker';
import { useGroupExecutionVerdicts } from '@/lib/groupExecutionVerdicts';
import { GroupExecutionNotice } from './GroupExecutionNotice';
import type { GroupExecutionVerdict } from '@breeze/shared';
import { DeviceGroupFormDialog } from '../devices/DeviceGroupFormDialog';
import { usePartnerGroupCapabilities } from '../devices/partnerGroups';
import { conditionIsComplete } from '../../lib/filterConditionCompleteness';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { readBody } from '../shared/states/useRead';
import { TargetCountNoOrganization, TargetCountRegion, TargetCountText } from './TargetCount';
import { countOfPreview, countOwner, RUN_EXCLUDED_STATUS, useTargetCount } from './useTargetCount';

type TargetMode = 'all' | 'manual' | 'groups' | 'filter';

interface SiteOption {
  id: string;
  name: string;
}

interface GroupOption {
  id: string;
  name: string;
  deviceCount?: number;
  type?: 'static' | 'dynamic';
}

interface ProvidedDeviceOption {
  id: string;
  hostname: string;
  os?: string;
  status?: string;
  excludeStatus?: string;
  siteId?: string;
  siteName?: string;
}

export interface DeviceTargetSelectorProps {
  value: DeploymentTargetConfig;
  onChange: (value: DeploymentTargetConfig) => void;
  modes?: TargetMode[];
  sites?: SiteOption[];
  groups?: GroupOption[];
  devices?: ProvidedDeviceOption[];
  showPreview?: boolean;
  requireCompleteSet?: boolean;
  /** Scopes the device options AND the self-fetched group list to one org. */
  orgId?: string;
  siteId?: string;
  status?: string;
  excludeStatus?: string;
  osType?: string;
  /**
   * The target runs things (scripts, automations, software deployments): say,
   * from the server's verdict, what will happen to each chosen group.
   */
  executionTarget?: boolean;
  /** The most devices one run takes: a group with more says so. */
  maxDevices?: number;
  /**
   * Which device groups the picker lists. `'organization'` (default): the
   * organization groups, of `orgId` when given. `'partner'`: the caller's
   * partner-wide groups only, whatever `orgId` says. Such a target covers all
   * organizations of the partner, so its devices are counted over all of them.
   */
  groupOwnerScope?: 'organization' | 'partner';
  /**
   * Partner group scope only: the selected group ids that are not among the
   * listed groups (an organization group stored on the target, or one left
   * from before the owner changed). Called once the list has loaded. They stay
   * selected and shown as not available until the user removes them. Reported
   * as `[]` once when the scope goes back to organization, and on unmount.
   * Must be stable (a state setter or a memoized function): a new function on
   * every render reports again on every render.
   */
  onUnavailableGroupsChange?: (groupIds: string[]) => void;
  onCanSubmitChange?: (canSubmit: boolean) => void;
  /** Whether a list this picker offers (groups, or devices while they are chosen) could not be read. Must be stable. */
  onReadFailedChange?: (failed: boolean) => void;
  className?: string;
}

const MODE_ICONS: Record<TargetMode, typeof Globe> = {
  all: Globe,
  manual: Monitor,
  groups: Users,
  filter: FilterIcon
};

const MODE_LABELS: Record<TargetMode, string> = {
  all: 'All Devices',
  manual: 'Select Devices',
  groups: 'Device Groups',
  filter: 'Advanced Filter'
};

const EMPTY_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'contains', value: '' }]
};

function modeFromTargetType(type: DeploymentTargetType): TargetMode {
  if (type === 'all') return 'all';
  if (type === 'devices') return 'manual';
  if (type === 'groups') return 'groups';
  if (type === 'filter') return 'filter';
  return 'all';
}

function targetTypeFromMode(mode: TargetMode): DeploymentTargetType {
  if (mode === 'all') return 'all';
  if (mode === 'manual') return 'devices';
  if (mode === 'groups') return 'groups';
  if (mode === 'filter') return 'filter';
  return 'all';
}

export function DeviceTargetSelector({
  value,
  onChange,
  modes = ['all', 'manual', 'groups', 'filter'],
  groups: propGroups,
  devices: propDevices,
  showPreview = true,
  requireCompleteSet = false,
  orgId,
  siteId,
  status,
  excludeStatus,
  osType,
  executionTarget = false,
  maxDevices,
  groupOwnerScope = 'organization',
  onUnavailableGroupsChange,
  onCanSubmitChange,
  onReadFailedChange,
  className = ''
}: DeviceTargetSelectorProps) {
  const partnerGroups = groupOwnerScope === 'partner';
  const { t } = useTranslation('common');
  const [activeMode, setActiveMode] = useState<TargetMode>(modeFromTargetType(value.type));
  const [deviceSearch, setDeviceSearch] = useState('');
  const [groups, setGroups] = useState<GroupOption[]>(propGroups ?? []);
  // Whether `groups` is the answer for the current owner scope (always so for
  // caller-provided groups): unavailable ids are only judged against a loaded list.
  const [groupsLoaded, setGroupsLoaded] = useState(Boolean(propGroups));
  // The owner scope the fetched `groups` were listed for. After the owner
  // changes, the previous owner's groups are not offered while the new list loads.
  const [groupsScope, setGroupsScope] = useState(groupOwnerScope);
  // Likewise for the organization they were listed for.
  const [groupsOrg, setGroupsOrg] = useState(orgId);
  const [groupsError, setGroupsError] = useState<LoadError | null>(null);
  const [groupsAttempt, setGroupsAttempt] = useState(0);
  const [saveAsGroupOpen, setSaveAsGroupOpen] = useState(false);
  // A group saved from the filter that the server would skip: the target stays
  // on the filter and the reason is shown here.
  const [skippedSavedGroup, setSkippedSavedGroup] = useState<{ name: string; verdict: GroupExecutionVerdict } | null>(null);
  // Bumped whenever the user moves on, so a late verdict for a saved group is dropped.
  const savedGroupRequest = useRef(0);
  useEffect(() => () => { savedGroupRequest.current += 1; }, [groupOwnerScope, orgId]);
  // Partner group scope: a saved group that is not partner-wide is never a
  // target here. The target stays on the filter and the reason is shown.
  const [notPartnerSavedGroup, setNotPartnerSavedGroup] = useState<string | null>(null);

  const filterConditions = value.filter ?? EMPTY_FILTER;
  // What is counted is what a run reaches: the devices of the target's owner,
  // never those of the organization the header happens to show. A target that
  // runs has no number while nobody has chosen whose it is.
  const countScope = { orgId: partnerGroups ? undefined : orgId, allOrgs: partnerGroups };
  const ownerUnknown = executionTarget && !partnerGroups && !orgId;
  const { preview, loading: previewLoading, error: previewError, pending: previewPending, incomplete: previewIncomplete, refresh } = useFilterPreview(
    activeMode === 'filter' ? filterConditions : null,
    {
      enabled: showPreview && activeMode === 'filter' && !ownerUnknown,
      ...countScope,
      owner: countOwner(countScope),
      forRun: executionTarget || undefined,
    }
  );
  const allDevicesCount = useTargetCount({
    target: activeMode === 'all' && !propDevices && !ownerUnknown ? { type: 'all' } : null,
    ...countScope,
    siteId,
    status,
    excludeStatus: excludeStatus ?? (executionTarget && !status ? RUN_EXCLUDED_STATUS : undefined),
    osType,
  });

  const fetchedDeviceOptions = useDeviceOptions({
    search: deviceSearch,
    includeIds: value.deviceIds,
    enabled: !propDevices && activeMode === 'manual',
    requireCompleteSet,
    ...countScope,
    siteId,
    status,
    excludeStatus,
    osType,
  });

  const providedDeviceOptions = useMemo<UseDeviceOptionsResult | null>(() => {
    if (!propDevices) return null;
    const options = propDevices.map((device) => ({
      id: device.id,
      hostname: device.hostname,
      displayName: null,
      osType: device.os ?? '',
      status: device.status ?? '',
      siteId: device.siteId || null,
      siteName: device.siteName || null,
    }));
    const ids = new Set(options.map((device) => device.id));
    const unresolved = (value.deviceIds ?? []).some((id) => !ids.has(id));
    const state = unresolved ? 'truncated' : options.length > 0 ? 'ready' : 'empty';
    return {
      options,
      page: {
        nextCursor: null,
        returned: options.length,
        total: options.length,
        hasMore: false,
        observedAt: '',
      },
      state,
      error: null,
      canSubmit: !unresolved,
      loadMore: async () => {},
      retry: () => {},
    };
  }, [propDevices, value.deviceIds]);

  const unfilteredDeviceOptions = providedDeviceOptions ?? fetchedDeviceOptions;
  const deviceOptions = excludeStatus
    ? { ...unfilteredDeviceOptions, options: unfilteredDeviceOptions.options.filter((device) => device.status !== excludeStatus) }
    : unfilteredDeviceOptions;

  useEffect(() => {
    if (propGroups) return;
    // Partner scope lists the caller's partner-wide groups only. Otherwise the
    // list is scoped to the org when the caller pins one: an org-owned
    // automation can only target its own org's groups, so other orgs' groups
    // are noise (and would be rejected on save).
    const url = partnerGroups
      ? '/device-groups?ownerScope=partner'
      : orgId ? `/device-groups?orgId=${encodeURIComponent(orgId)}` : '/device-groups';
    let active = true;
    setGroupsLoaded(false);
    setGroupsError(null);
    // A partner group's member count spans the partner's organizations; the
    // header-selected organization would narrow it to one, so it is not sent.
    const request = partnerGroups ? fetchWithAuth(url, { skipOrgIdInjection: true }) : fetchWithAuth(url);
    request.then((res) => readBody<unknown>(res)).then((data) => {
      if (!active) return;
      setGroups(asList(data, 'groups'));
      setGroupsScope(partnerGroups ? 'partner' : 'organization');
      setGroupsOrg(orgId);
      setGroupsLoaded(true);
    }).catch((err: unknown) => {
      // None when the session ended: the auth redirect takes over.
      if (active) setGroupsError(loadErrorFromThrown(err));
    });
    return () => { active = false; };
  }, [propGroups, orgId, partnerGroups, groupsAttempt]);

  const listedGroups = propGroups || (groupsScope === groupOwnerScope && (partnerGroups || groupsOrg === orgId)) ? groups : [];

  const readFailed = (modes.includes('groups') && groupsError !== null) || (activeMode === 'manual' && deviceOptions.state === 'error');
  useEffect(() => onReadFailedChange?.(readFailed), [readFailed, onReadFailedChange]);

  // Selected ids the list does not hold, such as a deleted group (#14313). Never
  // dropped silently: they stay selected and are shown as not available. In
  // partner scope they are reported to the caller too. A list the caller
  // provides may still be loading, so an organization's is judged only here.
  const unavailableGroupIds = useMemo(() => {
    if (!groupsLoaded || value.type !== 'groups') return [];
    if (!partnerGroups && (propGroups || groupsScope !== 'organization' || groupsOrg !== orgId)) return [];
    const listed = new Set(groups.map((group) => group.id));
    return (value.groupIds ?? []).filter((id) => !listed.has(id));
  }, [partnerGroups, propGroups, groupsLoaded, groups, groupsScope, groupsOrg, orgId, value.type, value.groupIds]);
  const unavailableKey = unavailableGroupIds.join(',');

  // Whether the caller holds a report from partner scope that a later `[]`
  // must clear; the latest callback, for the clear on unmount.
  const unavailableReported = useRef(false);
  const latestUnavailableCallback = useRef(onUnavailableGroupsChange);
  latestUnavailableCallback.current = onUnavailableGroupsChange;

  useEffect(() => {
    if (!partnerGroups) {
      // Back to organization scope: clear the caller's last report, once.
      if (!unavailableReported.current) return;
      unavailableReported.current = false;
      onUnavailableGroupsChange?.([]);
      return;
    }
    if (!groupsLoaded) return;
    unavailableReported.current = true;
    onUnavailableGroupsChange?.(unavailableGroupIds);
    // The joined key stands for the array, whose identity changes every render.
  }, [partnerGroups, groupsLoaded, unavailableKey, onUnavailableGroupsChange]);

  useEffect(() => () => {
    if (!unavailableReported.current) return;
    unavailableReported.current = false;
    latestUnavailableCallback.current?.([]);
  }, []);

  // An unavailable id already says why; it is not asked about.
  const chosenGroupIds = activeMode === 'groups'
    ? (value.groupIds ?? []).filter((id) => !unavailableGroupIds.includes(id))
    : [];
  const verdicts = useGroupExecutionVerdicts(chosenGroupIds, { enabled: executionTarget });

  useEffect(() => {
    if (activeMode !== 'manual') onCanSubmitChange?.(true);
  }, [activeMode, onCanSubmitChange]);

  const handleModeChange = (mode: TargetMode) => {
    setActiveMode(mode);
    savedGroupRequest.current += 1;
    setSkippedSavedGroup(null);
    setNotPartnerSavedGroup(null);
    const type = targetTypeFromMode(mode);
    onChange({
      type,
      deviceIds: mode === 'manual' ? (value.deviceIds ?? []) : undefined,
      groupIds: mode === 'groups' ? (value.groupIds ?? []) : undefined,
      filter: mode === 'filter' ? (value.filter ?? EMPTY_FILTER) : undefined
    });
  };

  const handleGroupToggle = (groupId: string, checked: boolean) => {
    const current = new Set(value.groupIds ?? []);
    if (checked) current.add(groupId); else current.delete(groupId);
    onChange({ ...value, type: 'groups', groupIds: Array.from(current) });
  };

  const handleFilterChange = (conditions: FilterConditionGroup) => {
    savedGroupRequest.current += 1;
    onChange({ ...value, type: 'filter', filter: conditions });
  };

  // Save as group: the filter becomes a device group and the target refers to
  // it, so the set is the one every other feature targeting the group sees.
  // Offered only where this picker accepts group targets; with partner groups,
  // only to a user who can create a partner-wide group (PartnerGroupCreateGate).
  const canSaveAsGroup = modes.includes('groups');
  const filterHasValue = filterHasConditionValue(filterConditions);

  const handleGroupSaved = async (group: {
    id: string;
    name?: string;
    type?: 'static' | 'dynamic';
    deviceCount?: number;
    ownerScope?: 'organization' | 'partner';
  }) => {
    setSaveAsGroupOpen(false);
    const request = ++savedGroupRequest.current;
    // Partner group scope lists and selects partner-wide groups only.
    if (partnerGroups && group.ownerScope !== 'partner') {
      setSkippedSavedGroup(null);
      setNotPartnerSavedGroup(group.name ?? group.id);
      return;
    }
    setNotPartnerSavedGroup(null);
    const option: GroupOption = {
      id: group.id,
      name: group.name ?? group.id,
      type: group.type,
      deviceCount: group.deviceCount,
    };
    setGroups((current) => current.some((g) => g.id === group.id) ? current : [...current, option]);
    setSkippedSavedGroup(null);
    // Do not move the target onto a group the server would skip: keep the
    // filter and say why. No answer does not hold the choice back.
    if (executionTarget) {
      const verdict = (await verdicts.load([option.id])).get(option.id);
      if (request !== savedGroupRequest.current) return;
      if (verdict?.execution.source === 'refused') {
        setSkippedSavedGroup({ name: option.name, verdict });
        return;
      }
    }
    setActiveMode('groups');
    onChange({ type: 'groups', groupIds: [group.id] });
  };

  return (
    <div className={`rounded-lg border bg-card ${className}`}>
      {/* Mode tabs */}
      <div className="flex flex-wrap border-b">
        {modes.map(mode => {
          const Icon = MODE_ICONS[mode];
          const isActive = mode === activeMode;
          return (
            <button
              key={mode}
              type="button"
              onClick={() => handleModeChange(mode)}
              className={`flex items-center gap-2 px-4 py-3 text-sm font-medium transition border-b-2 -mb-px ${
                isActive
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground hover:border-muted-foreground/30'
              }`}
            >
              <Icon className="h-4 w-4" />
              {t(/* i18n-dynamic */ `filters.targets.modes.${mode}`, { defaultValue: MODE_LABELS[mode] })}
            </button>
          );
        })}
      </div>

      {/* Mode content */}
      <div className="p-4">
        {activeMode === 'all' && (
          <div className="flex items-center gap-3 py-4">
            <Globe className="h-8 w-8 text-muted-foreground" />
            <div>
              <p className="font-medium">{t('filters.targets.allManaged')}</p>
              <div className="text-sm text-muted-foreground">
                {propDevices
                  ? <TargetCountText count={{ devices: propDevices.length }} />
                  : ownerUnknown
                    ? <TargetCountNoOrganization />
                    : <TargetCountRegion read={allDevicesCount} allOrgs={partnerGroups} />}
              </div>
            </div>
          </div>
        )}

        {activeMode === 'manual' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">
                {t('filters.targets.selectedDevices', { count: value.deviceIds?.length ?? 0 })}
              </span>
            </div>
            <DeviceOptionPicker
              result={deviceOptions}
              selectedIds={value.deviceIds ?? []}
              onSelectedIdsChange={(deviceIds) => onChange({ ...value, type: 'devices', deviceIds })}
              search={deviceSearch}
              onSearchChange={setDeviceSearch}
              showSelectAll={requireCompleteSet}
              onCanSubmitChange={onCanSubmitChange}
            />
          </div>
        )}

        {activeMode === 'groups' && (
          <div className="space-y-3">
            <span className="text-sm font-medium">
              {t('filters.targets.selectedGroups', { count: value.groupIds?.length ?? 0 })}
            </span>
            <StateRegion label={t('filters.targets.modes.groups')} className="max-h-64 overflow-y-auto space-y-1">
              {unavailableGroupIds.map((groupId) => (
                <label
                  key={groupId}
                  className="flex cursor-pointer items-center gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
                >
                  <input
                    type="checkbox"
                    data-testid={`group-checkbox-${groupId}`}
                    checked
                    onChange={(e) => handleGroupToggle(groupId, e.target.checked)}
                    className="h-4 w-4 rounded border-muted text-primary focus:ring-primary"
                  />
                  <span data-testid={`group-unavailable-${groupId}`} className="flex-1 min-w-0 text-xs text-warning-ink">
                    {t('filters.targets.unavailableGroup', { id: groupId })}
                  </span>
                </label>
              ))}
              {groupsError ? (
                <ErrorState
                  size="sm"
                  title={t('filters.targets.groupsFailed')}
                  message={groupsError.message}
                  kind={groupsError.kind === 'timeout' ? 'timeout' : 'error'}
                  onRetry={() => { setGroupsError(null); setGroupsAttempt((n) => n + 1); }}
                  testId="target-groups-error"
                />
              ) : !propGroups && !groupsLoaded ? (
                <LoadingState layout="block" label={t('filters.targets.groupsLoading')} testId="target-groups-loading" />
              ) : listedGroups.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted-foreground">{t('filters.targets.noGroups')}</p>
              ) : (
                listedGroups.map(group => {
                  const checked = value.groupIds?.includes(group.id) ?? false;
                  return (
                    <label
                      key={group.id}
                      className="flex cursor-pointer items-center gap-3 rounded-md border bg-background px-3 py-2 text-sm transition hover:bg-muted/40"
                    >
                      <input
                        type="checkbox"
                        data-testid={`group-checkbox-${group.id}`}
                        checked={checked}
                        onChange={(e) => handleGroupToggle(group.id, e.target.checked)}
                        className="h-4 w-4 rounded border-muted text-primary focus:ring-primary"
                      />
                      <div className="flex-1 min-w-0">
                        <span className="font-medium">{group.name}</span>
                        {group.type === 'dynamic' && (
                          <span
                            data-testid={`group-dynamic-${group.id}`}
                            className="ml-2 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary"
                          >
                            {t('filters.targets.dynamic', { defaultValue: 'Dynamic' })}
                          </span>
                        )}
                        {typeof group.deviceCount === 'number' && (
                          <span className="ml-2 text-xs text-muted-foreground">
                            ({t('filters.targets.deviceCount', { count: group.deviceCount })})
                          </span>
                        )}
                        {maxDevices !== undefined && (group.deviceCount ?? 0) > maxDevices && (
                          <span className="mt-1 block text-xs text-destructive-ink" data-testid={`group-over-limit-${group.id}`}>
                            {t('filters.targets.groupOverLimit', { max: formatNumber(maxDevices) })}
                          </span>
                        )}
                        {checked && <GroupExecutionNotice verdict={verdicts.verdictFor(group.id)} partnerWide={partnerGroups} className="mt-1" />}
                      </div>
                    </label>
                  );
                })
              )}
            </StateRegion>
          </div>
        )}

        {activeMode === 'filter' && (
          <div className="space-y-4">
            <FilterBuilder
              value={filterConditions}
              onChange={handleFilterChange}
              filterFields={TARGET_FILTER_FIELDS}
              showPreview={false}
            />

            {showPreview && ownerUnknown && (
              <p className="text-sm text-muted-foreground"><TargetCountNoOrganization /></p>
            )}
            {showPreview && !ownerUnknown && (
              <FilterPreview
                // Never the devices of another filter, or of another owner.
                preview={previewPending ? null : preview}
                summary={preview && !previewPending && (preview.organizationCount !== undefined || preview.runRefused)
                  ? <TargetCountText count={countOfPreview(preview)} allOrgs={partnerGroups} />
                  : undefined}
                loading={previewLoading || previewPending}
                error={previewPending ? null : previewError}
                incomplete={previewIncomplete}
                onRefresh={refresh}
              />
            )}

            {skippedSavedGroup && (
              <div
                role="alert"
                data-testid="target-saved-group-refused"
                className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
              >
                <p className="font-medium">
                  {t('filters.targets.savedGroupNotSelected', { name: skippedSavedGroup.name })}
                </p>
                <GroupExecutionNotice verdict={skippedSavedGroup.verdict} className="mt-1" />
              </div>
            )}

            {notPartnerSavedGroup && (
              <div
                role="alert"
                data-testid="target-saved-group-not-partner"
                className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
              >
                <p className="font-medium">
                  {t('filters.targets.savedGroupNotSelected', { name: notPartnerSavedGroup })}
                </p>
                <p className="mt-1">{t('filters.targets.savedGroupNotPartnerWide')}</p>
              </div>
            )}

            {canSaveAsGroup && (
              <PartnerGroupCreateGate enabled={partnerGroups}>
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="target-save-as-group"
                  onClick={() => setSaveAsGroupOpen(true)}
                  disabled={!filterHasValue}
                  title={filterHasValue ? t('devices:deviceGroupMenu.saveAsGroupTitle') : t('devices:deviceGroupMenu.buildFilterFirst')}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Save className="h-4 w-4" />
                  {t('devices:deviceGroupMenu.saveAsGroup')}
                </button>
              </div>
              </PartnerGroupCreateGate>
            )}
          </div>
        )}
      </div>

      {saveAsGroupOpen && (
        <DeviceGroupFormDialog
          open
          mode="create"
          initialFilter={filterConditions}
          // The group must be one this picker accepts: a partner-wide group with
          // partner groups; otherwise an organization group (of the pinned org,
          // when the caller pins one), as a partner-wide group would be refused.
          {...(partnerGroups ? { partnerOnly: true as const } : { organizationOnly: true, ownerOrgId: orgId })}
          onClose={() => setSaveAsGroupOpen(false)}
          onSaved={(group) => void handleGroupSaved(group)}
        />
      )}
    </div>
  );
}

/**
 * Renders its children only for a user who can create a partner-wide group,
 * when `enabled`. A component of its own so the capability hook (which reads
 * the auth store) runs only for pickers that list partner groups.
 */
function PartnerGroupCreateGate({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  if (!enabled) return <>{children}</>;
  return <PartnerGroupCapabilityCheck>{children}</PartnerGroupCapabilityCheck>;
}

function PartnerGroupCapabilityCheck({ children }: { children: ReactNode }) {
  const { canCreatePartnerGroup } = usePartnerGroupCapabilities();
  return canCreatePartnerGroup ? <>{children}</> : null;
}

/**
 * Whether any condition, at any depth, is complete (a value-less operator
 * counts): enough to offer Save as group. The group dialog names any condition
 * still incomplete (#14356).
 */
function filterHasConditionValue(group: FilterConditionGroup): boolean {
  return group.conditions.some((condition) =>
    'conditions' in condition ? filterHasConditionValue(condition) : conditionIsComplete(condition));
}

export default DeviceTargetSelector;
