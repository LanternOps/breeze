import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { useOrgStore } from '../../stores/orgStore';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { formatNumber } from '../../lib/i18n/format';
import { fetchAllPages, ListFetchError } from '@/lib/fetchAllPages';
import { attachMonitors, attachReport, isLinkedToFeaturePolicy, type AttachTo, type MonitorToAttach } from './attachMonitors';
import { useListLoad, type ListLoadResult } from './useListLoad';
import ListLoadNotice from './ListLoadNotice';
import { StateRegion } from '../shared/states/StateRegion';
import ProgressBar from '../shared/ProgressBar';
import { showToast } from '../shared/Toast';

type ConfigPolicy = { id: string; name: string; orgId?: string | null; status?: string };
type Site = { id: string; name: string };
type Group = { id: string; name: string; ownerScope?: 'organization' | 'partner' };
type MonitorOption = { id: string; name: string; orgId: string | null };

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

/** Every policy that is not archived, the inactive ones marked: the route answers 25 by default and at most 100. */
async function loadPolicies(): Promise<ListLoadResult<ConfigPolicy>> {
  let truncated = false;
  const data = await fetchAllPages<ConfigPolicy>(async (page, limit) => {
    const response = await fetchWithAuth(`/configuration-policies?limit=${limit}&page=${page}`);
    if (!response.ok) throw new ListFetchError(response.status, `Policies read failed (status ${response.status})`);
    return response.json();
  }, { strictShape: true, onTruncated: () => { truncated = true; } });
  if (data === null) throw new Error('Policies response was empty');
  return { data: data.filter((policy) => policy.status !== 'archived'), truncated };
}

const loadSites = async (): Promise<ListLoadResult<Site>> => ({ data: await fetchAllSites<Site>('/orgs/sites'), truncated: false });

type TargetLevel = 'organization' | 'site' | 'device_group' | 'partner';

const isInactive = (policy: ConfigPolicy | undefined) => policy?.status === 'inactive';
const policyHref = (id: string) => `/configuration-policies/${id}`;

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
  // After a run that left some out: those that can be asked for again.
  const [remaining, setRemaining] = useState<readonly MonitorToAttach[] | null>(null);
  const asked = remaining ?? together;
  // A policy of one organization takes its monitors and those for all organizations; a policy for all takes only the
  // latter. So a new policy is made for a monitor that has an organization, when there is one.
  const ordered = [...asked.filter((monitor) => monitor.orgId), ...asked.filter((monitor) => !monitor.orgId)];
  const mixedOwners = new Set(ordered.flatMap((monitor) => monitor.orgId ?? [])).size > 1;
  const monitorId = ordered[0]?.id ?? one.monitorId;
  const monitorName = ordered[0]?.name ?? one.monitorName;
  const orgId = ordered.length > 0 ? ordered[0]!.orgId : one.orgId;
  const { t } = useTranslation(['monitoring', 'common']);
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
  // Null until somebody chooses: the dialog then starts on a new policy when there is no other.
  const [pickedMode, setMode] = useState<'existing' | 'new' | null>(preselectedGroupId ? 'new' : null);
  const policies = useListLoad(loadPolicies, open);
  const siteList = useListLoad(loadSites, open);
  const sites = siteList.data;
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupsError, setGroupsError] = useState<string>();
  const [selectedPolicyId, setSelectedPolicyId] = useState('');
  const [pickedLevel, setLevel] = useState<TargetLevel>(preselectedGroupId ? 'device_group' : 'organization');
  const [targetId, setTargetId] = useState(preselectedGroupId ?? '');
  const [policyName, setPolicyName] = useState('');
  // A name that somebody typed is not replaced by a suggestion.
  const [nameTyped, setNameTyped] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [report, setReport] = useState<ReturnType<typeof attachReport> | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  // Asked before each request: by Cancel, and when the dialog goes under the run.
  const stop = useRef(false);
  useEffect(() => {
    stop.current = false;
    return () => { stop.current = true; };
  }, []);
  // The policy an unfinished run created: the list may have been read before.
  const [created, setCreated] = useState<ConfigPolicy | null>(null);
  // An unfinished run attached some: the page has something to read again.
  const [changed, setChanged] = useState(false);
  const leave = () => (changed ? onDeployed() : close());
  const onClose = () => {
    if (!(several && submitting)) return leave();
    // The request that is running is not taken back. The rest is not sent.
    stop.current = true;
    setStopping(true);
  };

  // As the server decides it: a policy of one organization takes its monitors and those for all organizations.
  const fits = (policy: ConfigPolicy) => !monitorOrgId || policy.orgId === monitorOrgId;
  const known = created && !policies.data.some((policy) => policy.id === created.id) ? [...policies.data, created] : policies.data;
  const offeredPolicies = mixedOwners ? [] : known.filter(fits);
  const chosenPolicy = offeredPolicies.find((policy) => policy.id === selectedPolicyId);
  const chosenPolicyId = chosenPolicy?.id ?? '';
  // A new policy belongs to whom the monitor belongs to, so one for a monitor of all organizations is for all too.
  const newIsPartnerWide = Boolean(effectiveMonitorId) && !monitorOrgId;
  const refusesNew = newIsPartnerWide && !canDeployPartnerWide;
  const noneToChoose = policies.status === 'success' && !policies.truncated && !mixedOwners && offeredPolicies.length === 0;
  const mode = pickedMode ?? (noneToChoose && !refusesNew ? 'new' : 'existing');
  // Only a policy of the partner can be assigned to all of its organizations.
  const offersAllOrganizations = newIsPartnerWide && canDeployPartnerWide;
  const level = pickedLevel === 'partner' && !offersAllOrganizations ? 'organization' : pickedLevel;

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
    if (!open || monitorId || several) return;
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
  }, [open, monitorId, several, t]);

  // The dialog stays mounted while it is closed: what was typed and chosen belongs to that opening.
  useEffect(() => {
    if (open) return;
    setMode(null);
    setLevel('organization');
    setTargetId('');
    setSelectedPolicyId('');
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
        : level === 'partner'
          ? t('common:layout.org.allOrganizations')
        : level === 'site'
          ? sites.find((s) => s.id === targetId)?.name
          : groups.find((g) => g.id === targetId)?.name;
    // A suggestion for the target before is not one for this.
    setPolicyName(targetName ? t('deploy.defaultName', { target: targetName }) : '');
  }, [open, mode, level, targetId, sites, groups, nameTyped, t]);

  const inactiveToast = (id: string) => ({
    detail: t('deploy.inactivePolicy'),
    action: { label: t('deploy.openPolicy'), onClick: () => void navigateTo(policyHref(id)) },
  });

  /** Several: says in the dialog what is left, with the policy that the repeat goes to. */
  const attachSeveral = async (to: AttachTo, policy: string) => {
    const result = await attachMonitors(ordered, to, { onProgress: setProgress, stopped: () => stop.current });
    const said = attachReport(result, policy);
    const left = [...result.refused.filter(({ gone }) => !gone).map(({ monitor }) => monitor), ...result.notSent];
    const complete = result.refused.length + result.notSent.length === 0;
    const nothingLeft = left.length === 0 && result.attached.length + result.unchanged.length > 0;
    if (complete || nothingLeft || stop.current) {
      // Stopped before the first request: there is nothing to say.
      if (result.notSent.length < ordered.length) {
        // The policy that took them is there, and is not in force.
        const waits = mode === 'existing' && isInactive(chosenPolicy) && !result.policyGone ? inactiveToast(chosenPolicyId) : null;
        const lines = [...said.lines, ...(waits ? [waits.detail] : [])];
        showToast({
          type: !complete || waits ? 'warning' : result.attached.length > 0 ? 'success' : 'info',
          message: said.headline,
          ...waits,
          ...(lines.length > 0 && { detail: lines.join(' · ') }),
        });
      }
      if (complete || result.readAgain) onDeployed();
      else leave();
      return;
    }
    setReport(said);
    setRemaining(left);
    setChanged((before) => before || result.readAgain);
    if (result.created) {
      setCreated({ ...result.created, name: policy });
      setSelectedPolicyId(result.created.id);
    }
    // One that took a monitor exists, also when the answer did not name it.
    if (result.created || result.attached.length > 0) setMode('existing');
    if (result.policyGone) {
      setCreated(null);
      setSelectedPolicyId('');
    }
    // It is not in the list any more, or may be there without an answer.
    if (result.policyGone || (mode === 'new' && !result.created)) policies.reload();
  };

  const handleSubmit = async () => {
    stop.current = false;
    setSubmitting(true);
    setError(undefined);
    setReport(null);
    // The list may be read again under the run, which must not change what was chosen.
    setMode(mode);
    const inactive = mode === 'existing' && isInactive(chosenPolicy);
    try {
      // Several do not get a policy that is named after the first of them.
      const newName = policyName.trim() || (several
        ? t('deploy.defaultName', { target: level === 'partner'
            ? t('common:layout.org.allOrganizations')
            : organizations.find((org) => org.id === organizationTargetId)?.name ?? ordered[0]!.name })
        : undefined);
      const body: AttachTo =
        mode === 'existing'
          ? { configPolicyId: chosenPolicyId }
          : level === 'partner'
            // The server takes the partner that owns the monitor, so there is no target to send.
            ? { createPolicyFor: { level, name: newName } } as AttachTo
          : {
              createPolicyFor: {
                level,
                targetId: level === 'organization' ? (organizationTargetId ?? '') : targetId,
                name: newName,
              },
            };
      if (mode === 'existing' && await isLinkedToFeaturePolicy(chosenPolicyId)) {
        // Cancelled meanwhile: nothing was sent.
        if (stop.current) leave();
        else setError(t('deploy.errors.linkedFeature'));
        return;
      }
      if (several) {
        setProgress(0);
        await attachSeveral(body, (mode === 'existing' ? offeredPolicies.find((policy) => policy.id === chosenPolicyId)?.name : newName) ?? '');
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
        successMessage: inactive ? undefined : t('deploy.attached'),
        onUnauthorized: UNAUTHORIZED,
      });
      if (inactive) showToast({ type: 'warning', message: t('deploy.attached'), ...inactiveToast(chosenPolicyId) });
      onDeployed();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      handleActionError(err, t('deploy.errors.attach'));
      setError(err instanceof Error ? err.message : t('deploy.errors.attach'));
    } finally {
      setSubmitting(false);
      setProgress(null);
      setStopping(false);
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

  const refusesSomePolicy = !canDeployPartnerWide && offeredPolicies.some((policy) => !policy.orgId);

  const noPolicyFits = noneToChoose && known.length > 0;

  const canSubmit = Boolean(effectiveMonitorId) && !mixedOwners && (
    mode === 'existing'
      ? !!chosenPolicyId
      : refusesNew ? false : level === 'partner' ? true : level === 'organization'
        ? !!organizationTargetId
        : !!targetId);

  return (
    <Dialog open={open} onClose={onClose} title={t('deploy.title')} labelledBy="deploy-monitor-dialog-title" className="flex max-h-[90vh] flex-col">
      <div className="flex min-h-0 flex-col" data-testid="deploy-monitor-dialog">
        <div className="border-b px-6 py-4">
          <h2 id="deploy-monitor-dialog-title" className="text-base font-semibold">{t('deploy.title')}</h2>
        </div>
        <fieldset disabled={submitting} className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
        {several ? ordered.length > 0 && (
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
        {!monitorId && !several && (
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
            <div>
              <select
                data-testid="deploy-monitor-existing-select"
                aria-label={t('deploy.selectPolicy')}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                value={chosenPolicyId}
                // Whoever is in the list chose it: a late answer does not take it away.
                onFocus={() => setMode('existing')}
                onChange={(e) => setSelectedPolicyId(e.target.value)}
              >
                <option value="">{t('deploy.selectPolicy')}</option>
                {offeredPolicies.map((policy) => (
                  <option key={policy.id} value={policy.id} disabled={!policy.orgId && !canDeployPartnerWide}>
                    {isInactive(policy)
                      ? t('deploy.inactiveOption', { name: policy.name, owner: policyOwner(policy) })
                      : `${policy.name} (${policyOwner(policy)})`}
                  </option>
                ))}
              </select>
              <div role="status" data-testid="deploy-monitor-inactive">
                {isInactive(chosenPolicy) && (
                  <p className="mt-2 text-sm text-warning-ink">
                    {t('deploy.inactivePolicy')}{' '}
                    <a href={policyHref(chosenPolicyId)} className="font-medium underline">{t('deploy.openPolicy')}</a>
                  </p>
                )}
              </div>
            </div>
            <ListLoadNotice list={policies} failedText={t('deploy.errors.loadPolicies')} testId="deploy-monitor-policies" />
          </>}
          {noPolicyFits && (
            <p className="text-sm text-muted-foreground" data-testid="deploy-monitor-no-policy-fits">{t('deploy.noPolicyFits')}</p>
          )}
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
                {(['organization', 'site', 'device_group', ...(offersAllOrganizations ? ['partner' as const] : [])] as const).map((lvl) => (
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

        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {report && (
          <div role="alert" className="space-y-1 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm" data-testid="deploy-monitor-report">
            <p className="font-medium">{report.headline}</p>
            {report.lines.map((line) => <p key={line} className="break-words">{line}</p>)}
          </div>
        )}
        </fieldset>

        {progress !== null && (
          <div role="status" className="border-t px-6 py-3" data-testid="deploy-monitor-progress">
            <ProgressBar
              current={progress}
              total={ordered.length}
              showCount={false}
              label={t('deploy.progress', { done: formatNumber(progress), total: formatNumber(ordered.length) })}
            />
          </div>
        )}

        <div className="flex justify-end gap-3 border-t px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={stopping}
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
          >
            {stopping ? t('deploy.stopping') : changed && !submitting ? t('common:actions.close') : t('deploy.cancel')}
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
