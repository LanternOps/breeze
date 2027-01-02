import { useState, useEffect, useCallback, useRef } from 'react';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ArrowRightLeft, Bot, Link2 } from 'lucide-react';
import AutomationForm, { type AutomationFormValues } from './AutomationForm';
import {
  asString,
  buildActionPayload,
  buildFailureTargets,
  failureChannelIds,
  isPlainRecord,
  normalizeActionForForm,
} from './automationActionPayload';
import { fetchAllPages, ListFetchError } from '@/lib/fetchAllPages';
import { useListLoad, type ListLoadResult } from '../monitoring/useListLoad';
import ListLoadNotice from '../monitoring/ListLoadNotice';
import JobListNotice from './JobListNotice';
import { fetchWithAuth } from '../../stores/auth';
import { throwIfNotOk } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { useJwtClaims } from '@/lib/authScope';
import { nameWithOrg } from '@/lib/nameWithOrg';
import { useNewRecordOrg } from '../../hooks/useNewRecordOrg';
import { NewRecordListsFailed, NewRecordOrgField } from '../shared/NewRecordOrgField';
import { useJobLists, useStoredEntries } from './useJobLists';
import { useOrgStore } from '../../stores/orgStore';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useDefaultTimezone } from '@/hooks/useDefaultTimezone';
import type { DeploymentTargetConfig } from '@breeze/shared';
import { ActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
import { navigateTo } from '@/lib/navigation';
import { listAddress, useListAddress } from '@/lib/listAddress';
import Breadcrumbs from '../layout/Breadcrumbs';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePageItemName } from '../layout/usePageItemName';
import { conversionErrorMessage } from './conversion/conversionApi';
import { AutomationSaveWarnings } from './AutomationSaveWarnings';
import { parseGroupTargetWarnings } from '@/lib/groupExecutionVerdicts';
import { keptJobFilterMessage, refusedJobFilterMessage } from '../filters/refusedTargetFilter';

type NotificationChannel = { id: string; name: string; type: string; orgId?: string | null };

type AutomationEditPageProps = {
  automationId?: string;
  isNew?: boolean;
};

/**
 * Every page of the notification channels; a page that fails fails the whole read.
 * Without `orgId` the organization the console is on bounds them; null reads every organization.
 */
async function loadChannels(orgId?: string | null): Promise<ListLoadResult<NotificationChannel>> {
  let truncated = false;
  const scope = orgId ? `&orgId=${encodeURIComponent(orgId)}` : '';
  const data = await fetchAllPages<NotificationChannel>(async (page, limit) => {
    const url = `/alerts/channels?page=${page}&limit=${limit}${scope}`;
    const response = await (orgId === null ? fetchWithAuth(url, { orgIdOverride: null }) : fetchWithAuth(url));
    if (!response.ok) throw new ListFetchError(response.status, `Channels read failed (status ${response.status})`);
    return response.json();
  }, { aliasKeys: ['channels'], strictShape: true, onTruncated: () => { truncated = true; } });
  if (!data) throw new Error('Channels response has no list');
  return { data, truncated };
}

export default function AutomationEditPage({ automationId, isNew = false }: AutomationEditPageProps) {
  const { t } = useTranslation('scripts');
  const home = useListAddress('jobs');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, t('automationEditPage.errors.fetch'));
  const [defaultValues, setDefaultValues] = useState<Partial<AutomationFormValues>>();
  usePageItemName(isNew ? undefined : defaultValues?.name);
  const [webhookUrl, setWebhookUrl] = useState<string>();
  const [webhookSecretStored, setWebhookSecretStored] = useState<boolean>();
  // The zone the stored schedule runs in. Undefined when there is no stored schedule.
  const [storedTimezone, setStoredTimezone] = useState<string>();
  // Sent back with a save: it can hold more than the channels the form lists.
  const [storedFailureTargets, setStoredFailureTargets] = useState<Record<string, unknown>>();
  // #3824: a seeded, agent-owned automation is read-only — render a notice
  // instead of the editor. The API 409s on save anyway.
  const [managedByAgentId, setManagedByAgentId] = useState<string | null>(null);
  // #5287: an automation compiled from a monitor is likewise read-only here —
  // the API 409s (`automation_managed_by_monitor`) on save. Takes priority
  // over the agent-managed notice below since a monitor-compiled automation
  // is never also agent-owned in practice.
  const [managedByMonitorId, setManagedByMonitorId] = useState<string | null>(null);
  // #5221 W06: a Job switched to a flow is frozen (the API 409s
  // `automation_converted`); show where it lives now instead of the editor.
  const [movedToFlowId, setMovedToFlowId] = useState<string | null>(null);
  // #8599: the stored owner org (null/undefined for a partner-wide automation).
  // Scopes the group picker and decides which target modes are offered.
  const [storedOwnerOrgId, setStoredOwnerOrgId] = useState<string>();
  // #13871: a save answered with warnings (a chosen group, or the filter kept, runs on no device)
  // stays on the page to show them instead of returning to the list.
  const [savedWarnings, setSavedWarnings] = useState<{ warnings: string[]; groupIds: string[] } | null>(null);

  // Ownership axis (#2133, mirrors software/ComplianceDashboard #2126):
  // partner-scope creators may own an automation partner-wide.
  const organizations = useOrgStore((s) => s.organizations);
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  // JWT claims exist only in the browser, so the server always renders the
  // claims-less (org-scope) markup. Reveal the partner-only owner selector after
  // mount so the first client render matches it and hydration stays clean (#12601).
  // The ownerScope default also feeds markup (partner-wide narrows the target
  // modes), so it is held at the server value until mount and the form is
  // remounted (key) with the real default; nothing is typed yet at that point.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // A new job belongs to the organization in view when the page opened, or to the one chosen in the form.
  const jwt = useJwtClaims();
  const newOrg = useNewRecordOrg(jwt.status === 'resolved' && jwt.claims.scope === 'organization');
  const [partnerOwned, setPartnerOwned] = useState(false);
  const orgUnset = isNew && !partnerOwned && newOrg.asks && newOrg.orgId === null;
  // Save was held because no organization is chosen.
  const [orgUnsetHeld, setOrgUnsetHeld] = useState(false);
  const orgRef = useRef<HTMLSelectElement>(null);
  // Whose sites, groups, scripts, software and channels the form offers; null is every organization's.
  const listOrg = !isNew ? undefined : partnerOwned ? null : newOrg.listOrg;
  const lists = useJobLists(listOrg);
  const stored = (field: 'scriptId' | 'catalogId') =>
    (defaultValues?.actions ?? []).flatMap((action) => action[field] || []);
  const storedScripts = useStoredEntries('scripts', stored('scriptId'), { rows: lists.scripts, status: lists.paged.scripts.status }, listOrg);
  const storedSoftware = useStoredEntries(
    'softwareCatalog', stored('catalogId'), { rows: lists.softwareCatalog, status: lists.paged.softwareCatalog.status }, listOrg,
  );
  const orgName = listOrg === null && organizations.length > 1
    ? (id: string) => organizations.find((org) => org.id === id)?.name
    : undefined;

  const fetchAutomation = useCallback(async () => {
    if (!automationId || isNew) return;

    try {
      setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth(`/automations/${automationId}`);
      throwIfNotOk(response);
      const data = await response.json();
      const automation = data.automation ?? data;
      setManagedByAgentId(asString(automation.managedByAgentId) ?? null);
      setManagedByMonitorId(asString(automation.managedByMonitorId) ?? null);
      const conversion = isPlainRecord(automation.conversion) ? automation.conversion : null;
      setMovedToFlowId(
        conversion && conversion.state === 'switched' ? asString(conversion.flowId) ?? null : null,
      );
      setStoredOwnerOrgId(asString(automation.orgId));

      const trigger = isPlainRecord(automation.trigger)
        ? automation.trigger
        : isPlainRecord(automation.triggerConfig)
          ? automation.triggerConfig
          : {};

      const triggerType = (
        asString(automation.triggerType)
        ?? asString(trigger.type)
        ?? 'manual'
      ) as AutomationFormValues['triggerType'];

      const notificationTargets = isPlainRecord(automation.notificationTargets)
        ? automation.notificationTargets
        : undefined;

      const [firstFailureChannelId, ...otherFailureChannelIds] = failureChannelIds(notificationTargets);
      const notifyOnFailureChannelId = firstFailureChannelId
        ?? asString(automation.notifyOnFailureChannelId);

      const targetConfig = isPlainRecord(automation.conditions)
        ? automation.conditions as DeploymentTargetConfig
        : undefined;

      const formActions = Array.isArray(automation.actions)
        ? automation.actions.map(normalizeActionForForm)
        : [{ type: 'run_script' as const }];

      // A stored schedule without a zone runs in UTC (`normalizeAutomationTrigger`).
      const timezone = triggerType === 'schedule' ? asString(trigger.timezone) || 'UTC' : undefined;

      setDefaultValues({
        // orgId NULL = partner-wide (#2133). Only an explicit null counts: a
        // payload without the field is treated as org-owned.
        ownerScope: automation.orgId === null ? 'partner' : 'organization',
        name: asString(automation.name) ?? '',
        description: asString(automation.description),
        triggerType,
        cronExpression: asString(trigger.cronExpression) ?? asString(trigger.cron),
        scheduleTimezone: timezone,
        eventType: asString(trigger.eventType) ?? asString(trigger.event),
        // #6367 W05c2: round-trip the stored filter untouched. Absent stays
        // absent so an automation with no filter never gains an empty `{}`.
        eventFilter: isPlainRecord(trigger.filter) ? trigger.filter : undefined,
        webhookSecret: asString(trigger.secret) ?? asString(trigger.webhookSecret),
        conditions: Array.isArray(automation.conditions) ? automation.conditions : [],
        targetConfig,
        actions: formActions,
        onFailure: (asString(automation.onFailure) ?? 'stop') as AutomationFormValues['onFailure'],
        notifyOnFailureChannelId,
        otherFailureChannelIds
      });

      setWebhookUrl(asString(trigger.webhookUrl));
      // The server answers with a mark in place of the secret itself.
      setWebhookSecretStored(asString(trigger.type) === 'webhook'
        ? (isPlainRecord(trigger.secret) ? trigger.secret.hasSecret === true : Boolean(trigger.secret ?? trigger.webhookSecret))
        : undefined);
      setStoredFailureTargets(notificationTargets);
      setStoredTimezone(timezone);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [automationId, isNew, stableT]);

  // The automation's own organization decides which channels it may name: a list
  // of the organization that is open would call its channels unknown.
  const loadOwnerChannels = useCallback(() => loadChannels(isNew ? listOrg : storedOwnerOrgId), [isNew, listOrg, storedOwnerOrgId]);
  const channels = useListLoad(loadOwnerChannels, !loading);
  // A list could not be read. While the header shows another organization, Save waits for it.
  const [targetReadFailed, setTargetReadFailed] = useState(false);
  const [targetReadKey, setTargetReadKey] = useState(0);
  const listsBlocked = isNew && !partnerOwned && newOrg.elsewhere
    && (lists.failed || channels.status === 'error' || targetReadFailed);
  const channelsLoaded = channels.status === 'success' && !channels.truncated;
  // A user of one organization is not shown the channels of all organizations, which its jobs may still name.
  const channelsComplete = channelsLoaded && jwt.status === 'resolved' && ['partner', 'system'].includes(jwt.claims.scope ?? '');

  useEffect(() => { void fetchAutomation(); }, [fetchAutomation]);

  // Only a schedule made here takes the default zone; a stored one keeps its own.
  const defaultTimezone = useDefaultTimezone(storedTimezone === undefined);
  const scheduleTimezone = storedTimezone ?? defaultTimezone;

  const handleSubmit = async (values: AutomationFormValues) => {
    if (orgUnset) {
      setOrgUnsetHeld(true);
      orgRef.current?.focus();
      return;
    }
    if (listsBlocked) return; // the page says why, with Retry
    setSaving(true);
    setError(undefined);

    try {
      const trigger =
        values.triggerType === 'schedule'
          ? {
              type: 'schedule',
              cronExpression: values.cronExpression,
              timezone: values.scheduleTimezone ?? scheduleTimezone
            }
          : values.triggerType === 'event'
            ? {
                type: 'event',
                eventType: values.eventType,
                // #6367 W05c2: existing non-alert filters (ruleId,
                // configPolicyAlertRuleId, nested device.* keys, …) stay
                // intact even though their controls are hidden — only the
                // form itself edits `eventFilter`.
                ...(values.eventFilter ? { filter: values.eventFilter } : {})
              }
            : values.triggerType === 'webhook'
              ? {
                  type: 'webhook',
                  secret: values.webhookSecret?.trim() || undefined,
                  ...(webhookUrl ? { webhookUrl } : {})
                }
              : {
                  type: 'manual'
                };

      // A job that did not notify before and still does not keeps what it has
      // stored, unless a channel is gone: the server refuses a job naming one.
      const keepsUnusedTargets = values.onFailure !== 'notify'
        && defaultValues?.onFailure !== 'notify'
        && failureChannelIds(storedFailureTargets)
          .every((id) => !channelsLoaded || channels.data.some((channel) => channel.id === id));

      const payload = {
        name: values.name,
        description: values.description,
        trigger,
        conditions: values.targetConfig ?? values.conditions,
        actions: values.actions.map(buildActionPayload),
        onFailure: values.onFailure,
        // null clears what is stored; a key left out would keep it.
        notificationTargets: values.onFailure === 'notify'
          ? buildFailureTargets(storedFailureTargets, values.notifyOnFailureChannelId, values.otherFailureChannelIds ?? []) ?? null
          : keepsUnusedTargets ? undefined : null
      };

      if (isNew) {
        // ownerScope is create-only (#2133): ownership never changes after
        // creation, and the server rejects it on non-partner callers.
        Object.assign(payload, {
          enabled: true,
          // The API reads orgId from the body only (not ?orgId=), and 400s for a
          // multi-org partner without it. Partner-wide rows have no org.
          ...(values.ownerScope !== 'partner' && newOrg.orgId ? { orgId: newOrg.orgId } : {}),
          ...(isPartnerScope && values.ownerScope ? { ownerScope: values.ownerScope } : {})
        });
      }

      const url = isNew ? '/automations' : `/automations/${automationId}`;
      const method = isNew ? 'POST' : 'PUT';

      const warnings = await runAction({
        request: () => fetchWithAuth(url, {
          method,
          body: JSON.stringify(payload),
          // The job names its organization itself; the one in the header can be another.
          ...(isNew ? { orgIdOverride: values.ownerScope === 'partner' ? null : newOrg.orgId ?? undefined } : {}),
        }),
        // A filter target has no other warning than the one about its fields.
        parseSuccess: (body) => {
          const keptFilter = keptJobFilterMessage(body);
          return keptFilter ? [keptFilter] : parseGroupTargetWarnings(body);
        },
        errorFallback: t('automationEditPage.errors.save'),
        successMessage: t('automationEditPage.saved', { name: values.name }),
        // #8599: the API names the offending groups/devices; put that behind a
        // sentence that says what is wrong rather than a bare id list.
        // PARTNER_GROUP_TARGET_UNSUPPORTED has an `errors:` text written for
        // configuration policies, which runAction puts in `message`; on this
        // form the server's own `error` is the true reason.
        friendly: (code, message, body) => {
          if (code === 'INVALID_TARGET') return t('automationEditPage.errors.invalidTarget', { detail: message });
          if (code === 'PARTNER_GROUP_TARGET_UNSUPPORTED') {
            const serverError = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
            return t('automationEditPage.errors.invalidTarget', {
              detail: typeof serverError === 'string' && serverError ? serverError : message,
            });
          }
          return refusedJobFilterMessage(code, body) ?? conversionErrorMessage(code);
        },
      });

      if (warnings.length > 0) {
        const target = payload.conditions as Partial<DeploymentTargetConfig> | undefined;
        setSavedWarnings({ warnings, groupIds: target?.type === 'groups' ? target.groupIds ?? [] : [] });
        return;
      }
      setSaved(true);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('automationEditPage.errors.generic') });
      setError(err instanceof Error ? err.message : t('automationEditPage.errors.generic'));
    } finally {
      setSaving(false);
    }
  };

  // Saved without warnings: the page goes back to the list.
  const [saved, setSaved] = useState(false);
  const [formChanged, setFormChanged] = useState(false);
  useUnsavedGuard((formChanged || (isNew && newOrg.chosen)) && !saved, t('scriptForm.unsavedConfirm'));
  // In an effect, so that the guard has let go before the page is left.
  useEffect(() => {
    if (saved) void navigateTo(listAddress('jobs'));
  }, [saved]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('automationEditPage.loading')}</p>
        </div>
      </div>
    );
  }

  if (error && !defaultValues && !isNew) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchAutomation}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Breadcrumbs items={[
        { label: t('automationEditPage.breadcrumb.automations'), href: home },
        { label: isNew ? t('automationEditPage.breadcrumb.new') : (defaultValues?.name || t('automationEditPage.breadcrumb.edit')) }
      ]} />
      <div className="flex items-center gap-4">
        <a
          href={home}
          onClick={(event) => claimSamePageHashClick(event)}
          className="flex h-10 w-10 items-center justify-center rounded-md border hover:bg-muted"
          aria-label={t('automationEditPage.actions.backToAutomations')}
        >
          <ArrowLeft className="h-5 w-5" />
        </a>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {isNew ? t('automationEditPage.title.create') : t('automationEditPage.title.edit')}
          </h1>
          <p className="text-muted-foreground">
            {isNew
              ? t('automationEditPage.description.create')
              : t('automationEditPage.description.edit')}
          </p>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {savedWarnings ? (
        <AutomationSaveWarnings
          warnings={savedWarnings.warnings}
          groupIds={savedWarnings.groupIds}
          groupName={(id) => lists.groups.find((group) => group.id === id)?.name}
          onDone={() => void navigateTo(listAddress('jobs'))}
        />
      ) : movedToFlowId ? (
        <div className="rounded-lg border border-primary/30 bg-primary/5 p-6" data-testid="automation-moved-notice">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="h-5 w-5 text-primary" />
            <h2 className="text-sm font-semibold">{t('flows:conversion.state.switched')}</h2>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">{t('flows:conversion.panel.switchedNote')}</p>
          <a
            href={`/flows/${movedToFlowId}`}
            className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
            data-testid="automation-moved-flow-link"
          >
            {t('flows:conversion.panel.openFlow')}
          </a>
        </div>
      ) : managedByMonitorId ? (
        <div
          className="rounded-lg border border-blue-500/40 bg-blue-500/10 p-6"
          data-testid="automation-managed-notice"
        >
          <div className="flex items-center gap-2 text-blue-700 dark:text-blue-200">
            <Link2 className="h-5 w-5" />
            <h2 className="text-sm font-semibold">{t('monitoring:managed.readOnly')}</h2>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            {t('monitoring:managed.description')}
          </p>
          {/* Monitor detail page lands in a later wave — the route is reserved
              now so this link lights up without another edit here (#5287). */}
          <a
            href={`/alerts/monitors/${managedByMonitorId}`}
            className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
            data-testid="automation-managed-monitor-link"
          >
            {t('monitoring:managed.open')}
          </a>
        </div>
      ) : managedByAgentId ? (
        <div
          className="rounded-lg border border-purple-500/40 bg-purple-500/10 p-6"
          data-testid="automation-managed-notice"
        >
          <div className="flex items-center gap-2 text-purple-700 dark:text-purple-200">
            <Bot className="h-5 w-5" />
            <h2 className="text-sm font-semibold">{t('automationEditPage.managed.title')}</h2>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            {t('automationEditPage.managed.description')}
          </p>
        </div>
      ) : (
        <AutomationForm
          key={isNew && mounted ? 'mounted' : 'ssr'}
          onSubmit={handleSubmit}
          cancelHref={home}
          onChangedChange={setFormChanged}
          onPartnerOwnedChange={setPartnerOwned}
          onTargetReadFailedChange={setTargetReadFailed}
          targetReadKey={targetReadKey}
          organizationField={isNew && mounted && newOrg.asks ? (askThenChange) => (
            <NewRecordOrgField
              org={{ ...newOrg, choose: (id) => askThenChange(() => newOrg.choose(id)) }}
              id="automation-org"
              unsetMessage={orgUnsetHeld ? t('automationForm.scope.orgUnset') : null}
              selectRef={orgRef}
            />
          ) : undefined}
          defaultValues={isNew ? { ownerScope: mounted ? defaultOwnerScope : 'organization', ...defaultValues } : defaultValues}
          webhookUrl={webhookUrl}
          webhookSecretStored={webhookSecretStored}
          scheduleTimezone={scheduleTimezone}
          showOwnerScope={isNew && isPartnerScope && mounted}
          ownerOrgId={isNew ? newOrg.orgId ?? undefined : storedOwnerOrgId}
          submitLabel={isNew ? t('automationEditPage.actions.create') : t('automationEditPage.actions.saveChanges')}
          loading={saving || (isNew && saved)}
          sites={nameWithOrg(lists.sites, orgName)}
          groups={nameWithOrg(lists.groups, orgName)}
          scripts={nameWithOrg(lists.scripts, orgName)}
          notificationChannels={nameWithOrg(channels.data, orgName)}
          channelsLoaded={channelsLoaded}
          channelsComplete={channelsComplete}
          channelsNotice={
            <ListLoadNotice list={channels} failedText={t('automationForm.channels.loadFailed')} testId="automation-channels" />
          }
          softwareCatalog={nameWithOrg(lists.softwareCatalog, orgName)}
          actionLists={{
            storedScripts,
            storedSoftware,
            scriptsLoaded: lists.paged.scripts.status === 'success' && !lists.paged.scripts.truncated,
            softwareLoaded: lists.paged.softwareCatalog.status === 'success' && !lists.paged.softwareCatalog.truncated,
            scriptsNotice: (
              <JobListNotice
                list={lists.paged.scripts}
                shown={lists.scripts}
                reload={lists.reload}
                failedText={t('monitoring:editor.pickers.scriptsFailed')}
                testId="automation-scripts"
              />
            ),
            softwareNotice: (
              <JobListNotice
                list={lists.paged.softwareCatalog}
                shown={lists.softwareCatalog}
                reload={lists.reload}
                failedText={t('monitoring:editor.pickers.softwareFailed')}
                testId="automation-software"
              />
            ),
          }}
        />
      )}
      {listsBlocked && !savedWarnings && (
        <NewRecordListsFailed
          org={newOrg}
          onRetry={() => {
            lists.reload();
            channels.reload();
            setTargetReadFailed(false);
            setTargetReadKey((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
