import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { useOrgStore } from '../../stores/orgStore';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { formatNumber } from '../../lib/i18n/format';
import { fetchAllPages, ListFetchError } from '@/lib/fetchAllPages';
import { attachMonitors, isLinkedToFeaturePolicy, type AttachTo, type MonitorToAttach } from './attachMonitors';
import { useListLoad, type ListLoadResult } from './useListLoad';
import ListLoadNotice from './ListLoadNotice';
import { StateRegion } from '../shared/states/StateRegion';

type ConfigPolicy = { id: string; name: string; orgId?: string | null };
type Site = { id: string; name: string };
type Group = { id: string; name: string; ownerScope?: 'organization' | 'partner' };
type MonitorOption = { id: string; name: string; orgId: string | null };

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

/** Every active policy: the route answers 25 by default and at most 100. */
async function loadActivePolicies(): Promise<ListLoadResult<ConfigPolicy>> {
  let truncated = false;
  const data = await fetchAllPages<ConfigPolicy>(async (page, limit) => {
    const response = await fetchWithAuth(`/configuration-policies?status=active&limit=${limit}&page=${page}`);
    if (!response.ok) throw new ListFetchError(response.status, `Policies read failed (status ${response.status})`);
    return response.json();
  }, { strictShape: true, onTruncated: () => { truncated = true; } });
  if (data === null) throw new Error('Policies response was empty');
  return { data, truncated };
}

const loadSites = async (): Promise<ListLoadResult<Site>> => ({ data: await fetchAllSites<Site>('/orgs/sites'), truncated: false });

type TargetLevel = 'organization' | 'site' | 'device_group';

export interface DeployMonitorDialogProps {
  /**
   * The monitor to deploy. Omitted when the dialog is opened from a device
   * group ("Monitor this group"): it then asks which monitor first.
   */
  monitorId?: string;
  /** The monitors to deploy together to one policy, in place of `monitorId`, `monitorName` and `orgId`. */
  monitors?: readonly MonitorToAttach[];
  /** Its name, for a page that does not show it already. */
  monitorName?: string;
  /**
   * The monitor's own `orgId`, or `null`/`undefined` for a partner-wide
   * monitor. Used as the `createPolicyFor.targetId` when deploying at
   * organization level — the API requires a UUID `targetId` for every level,
   * including 'organization' (`monitorDefinitions.ts` `createPolicyFor`
   * schema).
   */
  orgId?: string | null;
  /**
   * Opened from a device group: starts on "Create a policy for" a device
   * group, with this group chosen.
   */
  preselectedGroupId?: string;
  /**
   * Who owns the preselected group. The server refuses an organization-owned
   * monitor on a partner-wide group, and a monitor of one organization on
   * another organization's group (`validateAssignmentTarget`); a partner-wide
   * monitor is accepted on any group of its partner, from a caller with
   * partner-wide write (deploying it creates a partner-wide policy). The
   * picker offers only the monitors the server accepts from this caller.
   */
  preselectedGroupOwner?: { ownerScope: 'organization' | 'partner'; orgId: string | null };
  open: boolean;
  onClose: () => void;
  onDeployed: () => void;
}

const NONE: readonly MonitorToAttach[] = [];

export default function DeployMonitorDialog({ monitors: together = NONE, preselectedGroupId, preselectedGroupOwner, open, onClose: close, onDeployed, ...one }: DeployMonitorDialogProps) {
  const several = together.length > 1;
  // A policy of one organization takes its monitors and those for all organizations; a policy for all takes only the
  // latter. So a new policy is made for a monitor that has an organization, when there is one.
  const ordered = [...together.filter((monitor) => monitor.orgId), ...together.filter((monitor) => !monitor.orgId)];
  const mixedOwners = new Set(ordered.flatMap((monitor) => monitor.orgId ?? [])).size > 1;
  const monitorId = ordered[0]?.id ?? one.monitorId;
  const monitorName = ordered[0]?.name ?? one.monitorName;
  const orgId = ordered.length > 0 ? ordered[0]!.orgId : one.orgId;
  const { t } = useTranslation('monitoring');
  // Without a monitor (opened from a group) the user picks one; its org then
  // stands where the `orgId` prop would.
  const [monitors, setMonitors] = useState<MonitorOption[]>([]);
  const [monitorsError, setMonitorsError] = useState<string>();
  const [monitorsLoaded, setMonitorsLoaded] = useState(false);
  const [pickedMonitorId, setPickedMonitorId] = useState('');
  const effectiveMonitorId = monitorId ?? pickedMonitorId;
  const monitorOrgId = monitorId ? orgId : monitors.find((monitor) => monitor.id === pickedMonitorId)?.orgId;
  // Org-owned monitor: deploy to its own org. Partner-wide monitor (orgId
  // null): fall back to whichever org is currently selected in the app chrome.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const policyOwner = (policy: ConfigPolicy) => policy.orgId
    ? organizations.find((org) => org.id === policy.orgId)?.name ?? t('deploy.unknownOrganization')
    : t('common:layout.org.allOrganizations');
  // The server's canManagePartnerWidePolicies, as /users/me reports it. Unknown
  // (not read yet) offers the monitor and leaves the refusal to the server.
  const canDeployPartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const organizationTargetId = monitorOrgId ?? currentOrgId ?? null;
  const [mode, setMode] = useState<'existing' | 'new'>(preselectedGroupId ? 'new' : 'existing');
  const policies = useListLoad(loadActivePolicies, open);
  const siteList = useListLoad(loadSites, open);
  const sites = siteList.data;
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupsError, setGroupsError] = useState<string>();
  const [selectedPolicyId, setSelectedPolicyId] = useState('');
  const [level, setLevel] = useState<TargetLevel>(preselectedGroupId ? 'device_group' : 'organization');
  const [targetId, setTargetId] = useState(preselectedGroupId ?? '');
  const [policyName, setPolicyName] = useState('');
  // A name that somebody typed is not replaced by a suggestion.
  const [nameTyped, setNameTyped] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  // The requests for the monitors that are left would go on behind a closed dialog.
  const onClose = () => { if (!(several && submitting)) close(); };

  useEffect(() => {
    if (!open) return;
    setGroupsError(undefined);
    // A preselected group may be partner-wide, so list every owner for it.
    void fetchWithAuth(monitorOrgId && !preselectedGroupId ? '/groups' : '/groups?ownerScope=all')
      .then((res) => {
        if (!res.ok) throw new Error(t('deploy.errors.loadGroups'));
        return res.json();
      })
      .then((data) => setGroups(data.data ?? data.groups ?? []))
      .catch(() => setGroupsError(t('deploy.errors.loadGroups')));
  }, [open, monitorOrgId, preselectedGroupId, t]);

  useEffect(() => {
    if (!open || monitorId) return;
    setMonitorsError(undefined);
    setMonitorsLoaded(false);
    void fetchWithAuth('/monitor-definitions')
      .then((res) => {
        if (!res.ok) throw new Error(t('deploy.errors.loadMonitors'));
        return res.json();
      })
      .then((data) => {
        setMonitors(Array.isArray(data?.data) ? data.data : []);
        setMonitorsLoaded(true);
      })
      .catch(() => setMonitorsError(t('deploy.errors.loadMonitors')));
  }, [open, monitorId, t]);

  // The dialog stays mounted while it is closed: a typed name belongs to the opening it was typed in.
  useEffect(() => {
    if (open) return;
    setPolicyName('');
    setNameTyped(false);
  }, [open]);

  // Each open from a group starts on that group.
  useEffect(() => {
    if (!open || !preselectedGroupId) return;
    setMode('new');
    setLevel('device_group');
    setTargetId(preselectedGroupId);
    setPickedMonitorId('');
  }, [open, preselectedGroupId]);

  useEffect(() => {
    if (!open || mode !== 'new' || nameTyped) return;
    const targetName =
      level === 'organization'
        ? undefined
        : level === 'site'
          ? sites.find((s) => s.id === targetId)?.name
          : groups.find((g) => g.id === targetId)?.name;
    if (targetName) setPolicyName(t('deploy.defaultName', { target: targetName }));
  }, [open, mode, level, targetId, sites, groups, nameTyped, t]);

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(undefined);
    try {
      const body: AttachTo =
        mode === 'existing'
          ? { configPolicyId: selectedPolicyId }
          : {
              createPolicyFor: {
                level,
                targetId: level === 'organization' ? (organizationTargetId ?? '') : targetId,
                name: policyName || undefined,
              },
            };
      if (mode === 'existing' && await isLinkedToFeaturePolicy(selectedPolicyId)) {
        setError(t('deploy.errors.linkedFeature'));
        return;
      }
      if (several) {
        await attachMonitors(ordered, body);
        onDeployed();
        return;
      }
      await runAction({
        request: () =>
          fetchWithAuth(`/monitor-definitions/${effectiveMonitorId}/attachments`, {
            method: 'POST',
            body: JSON.stringify(body),
          }),
        errorFallback: t('deploy.errors.attach'),
        friendly: (code) => (code === 'MONITOR_NOT_ATTACHABLE' ? t('deploy.errors.notAttachable') : undefined),
        successMessage: t('deploy.attached'),
        onUnauthorized: UNAUTHORIZED,
      });
      onDeployed();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('deploy.errors.attach'));
      setError(err instanceof Error ? err.message : t('deploy.errors.attach'));
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  // Opened from a group: only the monitors the server accepts on that group,
  // from this caller. A partner-wide monitor needs partner-wide write.
  const acceptedOnGroup = !preselectedGroupOwner
    ? monitors
    : preselectedGroupOwner.ownerScope === 'partner'
      ? monitors.filter((monitor) => monitor.orgId === null)
      : monitors.filter((monitor) => monitor.orgId === null || monitor.orgId === preselectedGroupOwner.orgId);
  const offeredMonitors = preselectedGroupOwner && !canDeployPartnerWide
    ? acceptedOnGroup.filter((monitor) => monitor.orgId !== null)
    : acceptedOnGroup;
  const partnerWideHidden = offeredMonitors.length < acceptedOnGroup.length;
  const noMonitorsOffered = Boolean(preselectedGroupOwner) && monitorsLoaded && !monitorsError && offeredMonitors.length === 0;

  // A new policy belongs to whom the monitor belongs to, so one for a monitor of all organizations is for all too.
  const newIsPartnerWide = Boolean(effectiveMonitorId) && !monitorOrgId;
  const refusesNew = newIsPartnerWide && !canDeployPartnerWide;
  const refusesSomePolicy = !canDeployPartnerWide && policies.data.some((policy) => !policy.orgId);

  const canSubmit = Boolean(effectiveMonitorId) && !mixedOwners && (
    mode === 'existing'
      ? !!selectedPolicyId
      : refusesNew ? false : level === 'organization'
        ? !!organizationTargetId
        : !!targetId);

  return (
    <Dialog open={open} onClose={onClose} title={t('deploy.title')} labelledBy="deploy-monitor-dialog-title">
      <div className="space-y-4" data-testid="deploy-monitor-dialog">
        <h2 id="deploy-monitor-dialog-title" className="text-sm font-semibold">
          {t('deploy.title')}
        </h2>
        {several ? (
          <div className="text-sm">
            <p className="font-medium">{t('deploy.monitorCount', { count: ordered.length, formatted: formatNumber(ordered.length) })}</p>
            <p className="max-h-24 overflow-y-auto text-muted-foreground">{ordered.map((monitor) => monitor.name).join(', ')}</p>
          </div>
        ) : monitorName && <p className="text-sm">{monitorName}</p>}
        {mixedOwners && (
          <p role="alert" className="text-sm text-destructive" data-testid="deploy-monitor-mixed-owners">{t('deploy.errors.mixedOwners')}</p>
        )}
        {(refusesNew || refusesSomePolicy) && (
          <p className="text-sm text-muted-foreground" data-testid="deploy-monitor-partner-wide-refused">{t('deploy.partnerWidePoliciesRefused')}</p>
        )}
        {!monitorId && (
          <div className="space-y-2">
            <label htmlFor="deploy-monitor-monitor-select" className="text-sm font-medium">{t('deploy.monitor')}</label>
            <select
              id="deploy-monitor-monitor-select"
              data-testid="deploy-monitor-monitor-select"
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              value={pickedMonitorId}
              onChange={(e) => setPickedMonitorId(e.target.value)}
            >
              <option value="">{t('deploy.selectMonitor')}</option>
              {offeredMonitors.map((monitor) => (
                <option key={monitor.id} value={monitor.id}>{monitor.name}</option>
              ))}
            </select>
            {partnerWideHidden && (
              <p className="text-sm text-muted-foreground" data-testid="deploy-monitor-partner-wide-hidden">
                {t('deploy.partnerWideMonitorsHidden')}
              </p>
            )}
            {noMonitorsOffered && (
              <p className="text-sm text-muted-foreground" data-testid="deploy-monitor-no-monitors">
                {preselectedGroupOwner?.ownerScope === 'partner'
                  ? t('deploy.noMonitorsForPartnerGroup')
                  : t('deploy.noMonitorsForOrganizationGroup')}
              </p>
            )}
            {monitorsError && (
              <p className="text-sm text-destructive" data-testid="deploy-monitor-monitors-error">{monitorsError}</p>
            )}
          </div>
        )}
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              checked={mode === 'existing'}
              onChange={() => setMode('existing')}
              data-testid="deploy-monitor-mode-existing"
            />
            {t('deploy.existingPolicy')}
          </label>
          {mode === 'existing' && <>
            <select
              data-testid="deploy-monitor-existing-select"
              className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              value={selectedPolicyId}
              onChange={(e) => setSelectedPolicyId(e.target.value)}
            >
              <option value="">{t('deploy.selectPolicy')}</option>
              {policies.data.map((policy) => (
                <option key={policy.id} value={policy.id} disabled={!policy.orgId && !canDeployPartnerWide}>
                  {policy.name} ({policyOwner(policy)})
                </option>
              ))}
            </select>
            <ListLoadNotice list={policies} failedText={t('deploy.errors.loadPolicies')} testId="deploy-monitor-policies" />
          </>}
        </div>

        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              checked={mode === 'new'}
              onChange={() => setMode('new')}
              disabled={refusesNew}
              data-testid="deploy-monitor-mode-new"
            />
            {t('deploy.newPolicy')}
          </label>
          {mode === 'new' && (
            <div className="space-y-2 pl-6">
              <select
                data-testid="deploy-monitor-level-select"
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                value={level}
                onChange={(e) => {
                  setLevel(e.target.value as TargetLevel);
                  setTargetId('');
                }}
              >
                {(['organization', 'site', 'device_group'] as const).map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {t(/* i18n-dynamic */ `deploy.levels.${lvl}`)}
                  </option>
                ))}
              </select>
              {level === 'organization' && !organizationTargetId && (
                <p className="text-sm text-destructive" data-testid="deploy-monitor-no-org">
                  {t('deploy.noOrgSelected')}
                </p>
              )}
              {level === 'site' && (
                <StateRegion label={t('deploy.levels.site')} className="space-y-2">
                <select
                  data-testid="deploy-monitor-target-select"
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                >
                  <option value="">{t('deploy.selectTarget')}</option>
                  {sites.map((site) => (
                    <option key={site.id} value={site.id}>
                      {site.name}
                    </option>
                  ))}
                </select>
                <ListLoadNotice list={siteList} failedText={t('deploy.errors.loadSites')} testId="deploy-monitor-sites" />
                </StateRegion>
              )}
              {level === 'device_group' && (
                <select
                  data-testid="deploy-monitor-target-select"
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  value={targetId}
                  onChange={(e) => setTargetId(e.target.value)}
                >
                  <option value="">{t('deploy.selectTarget')}</option>
                  {orgId ? groups.map((group) => (
                    <option key={group.id} value={group.id}>{group.name}</option>
                  )) : <>
                    {groups.some((group) => group.ownerScope === 'partner') && (
                      <optgroup label={t('deploy.partnerWideGroups')}>
                        {groups.filter((group) => group.ownerScope === 'partner').map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                      </optgroup>
                    )}
                    {groups.some((group) => group.ownerScope !== 'partner') && (
                      <optgroup label={t('deploy.organizationGroups')}>
                        {groups.filter((group) => group.ownerScope !== 'partner').map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                      </optgroup>
                    )}
                  </>}
                </select>
              )}
              {level === 'device_group' && groupsError && (
                <p className="text-sm text-destructive" data-testid="deploy-monitor-groups-error">
                  {groupsError}
                </p>
              )}
              <input
                data-testid="deploy-monitor-policy-name"
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                placeholder={t('deploy.policyName')}
                aria-label={t('deploy.policyName')}
                value={policyName}
                onChange={(e) => {
                  setPolicyName(e.target.value);
                  setNameTyped(true);
                }}
              />
            </div>
          )}
        </div>

        {error && <p className="text-sm text-destructive">{error}</p>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">
            {t('deploy.cancel')}
          </button>
          <button
            type="button"
            data-testid="deploy-monitor-submit"
            disabled={submitting || !canSubmit}
            onClick={() => void handleSubmit()}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {several && submitting ? t('common:states.saving') : t('deploy.attach')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
