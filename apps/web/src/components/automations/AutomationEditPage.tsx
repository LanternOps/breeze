import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ArrowRightLeft, Bot, Link2 } from 'lucide-react';
import AutomationForm, { type ActionFormValues, type AutomationFormValues } from './AutomationForm';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { fetchAllPages, ListFetchError } from '@/lib/fetchAllPages';
import { useListLoad, type ListLoadResult } from '../monitoring/useListLoad';
import ListLoadNotice from '../monitoring/ListLoadNotice';
import { useOrgStore } from '../../stores/orgStore';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import type { DeploymentTargetConfig } from '@breeze/shared';
import { ActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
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

type Site = { id: string; name: string };
type Group = { id: string; name: string };
// `runAs` (#4888): `GET /scripts` selects whole rows, so the saved run
// context is already on the wire — surfaced on the type so the run_script
// action's control can name the default it inherits ("Script default
// (System)") the way the other launch surfaces do.
type Script = { id: string; name: string; runAs?: 'system' | 'user' | 'elevated' };
type NotificationChannel = { id: string; name: string; type: string };
type SoftwareCatalogItem = { id: string; name: string; vendor?: string };

/**
 * Every page of the notification channels; a page that fails fails the whole read.
 * Without `orgId` the organization the console is on bounds them.
 */
async function loadChannels(orgId?: string): Promise<ListLoadResult<NotificationChannel>> {
  let truncated = false;
  const scope = orgId ? `&orgId=${encodeURIComponent(orgId)}` : '';
  const data = await fetchAllPages<NotificationChannel>(async (page, limit) => {
    const response = await fetchWithAuth(`/alerts/channels?page=${page}&limit=${limit}${scope}`);
    if (!response.ok) throw new ListFetchError(response.status, `Channels read failed (status ${response.status})`);
    return response.json();
  }, { aliasKeys: ['channels'], strictShape: true, onTruncated: () => { truncated = true; } });
  if (!data) throw new Error('Channels response has no list');
  return { data, truncated };
}

/**
 * The failure targets to save. The form edits the first channel only, so the
 * other stored channels and the emails stay. An emptied set is sent as empty:
 * the API keeps what is stored when the key is left out.
 */
function failureTargetsPayload(stored: Record<string, unknown> | null, channelId: string | undefined) {
  if (!stored) return channelId ? { channelIds: [channelId] } : undefined;
  const others = Array.isArray(stored.channelIds) ? stored.channelIds.slice(1).filter((id) => id !== channelId) : [];
  return { ...stored, channelIds: channelId ? [channelId, ...others] : others };
}

type AutomationEditPageProps = {
  automationId?: string;
  isNew?: boolean;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Narrows a stored `run_script` action's run context to the `script_run_as`
 * enum (#4888).
 *
 * `'elevated'` is INCLUDED even though the control cannot hand it out: it is a
 * legal stored value (`automationRuntime.normalizeAutomationActions` keeps
 * it), and dropping it here would mean opening an elevated automation for an
 * unrelated edit and silently downgrading it on save. `RunContextSelect`
 * renders it as a disabled option so the value is visible and survives the
 * round trip untouched.
 */
function asRunAs(value: unknown): 'system' | 'user' | 'elevated' | undefined {
  return value === 'system' || value === 'user' || value === 'elevated' ? value : undefined;
}

/**
 * #5128 W4 — read the stored offline behaviour back so opening an automation
 * for edit shows what is actually in effect. Absent stays absent: an action
 * saved before the field existed must round-trip byte-identically until the
 * operator changes it (the API defaults it to 'queue').
 */
function asWhenOffline(value: unknown): 'queue' | 'skip' | undefined {
  return value === 'queue' || value === 'skip' ? value : undefined;
}

function normalizeActionForForm(value: unknown): ActionFormValues {
  const action = isPlainRecord(value) ? value : {};
  const type = asString(action.type);

  if (type === 'send_notification') {
    return {
      type,
      notificationChannelId: asString(action.notificationChannelId) ?? asString(action.channelId)
    };
  }

  if (type === 'create_alert') {
    return {
      type,
      alertSeverity: (asString(action.alertSeverity) ?? asString(action.severity) ?? 'medium') as ActionFormValues['alertSeverity'],
      alertMessage: asString(action.alertMessage) ?? asString(action.message) ?? ''
    };
  }

  if (type === 'execute_command') {
    return {
      type,
      command: asString(action.command) ?? '',
      whenOffline: asWhenOffline(action.whenOffline)
    };
  }

  if (type === 'deploy_software') {
    return {
      type,
      catalogId: asString(action.catalogId) ?? asString(action.catalog_id)
    };
  }

  return {
    type: 'run_script',
    scriptId: asString(action.scriptId) ?? asString(action.script_id),
    // #4888 — read the stored run-context override back so opening an
    // automation for edit shows the choice that is actually in effect.
    // Without this the form would render "Script default" for an action that
    // overrides it, and the next save would erase the override.
    runAs: asRunAs(action.runAs),
    whenOffline: asWhenOffline(action.whenOffline)
  };
}

function buildActionPayload(action: ActionFormValues) {
  if (action.type === 'run_script') {
    return {
      type: action.type,
      scriptId: action.scriptId,
      // #4888 — this builder reconstructs each action field by field rather
      // than spreading the form values, so a field added to the form and NOT
      // added here is silently dropped between the operator clicking Save and
      // the request going out. That is precisely the bug #4888 was filed for
      // (the Fix flow's discarded run-as select), so it must not be
      // reintroduced one layer below the form. `undefined` is omitted by
      // JSON.stringify, which is what "Script default" has to serialise to.
      ...(action.runAs ? { runAs: action.runAs } : {}),
      // #5128 W4 — same field-by-field discipline as runAs above: omitted when
      // the operator never touched the control, so an untouched pre-#5128
      // action still serialises exactly as it did.
      ...(action.whenOffline ? { whenOffline: action.whenOffline } : {})
    };
  }

  if (action.type === 'send_notification') {
    return {
      type: action.type,
      notificationChannelId: action.notificationChannelId
    };
  }

  if (action.type === 'create_alert') {
    return {
      type: action.type,
      alertSeverity: action.alertSeverity,
      alertMessage: action.alertMessage
    };
  }

  if (action.type === 'deploy_software') {
    return {
      type: action.type,
      catalogId: action.catalogId
    };
  }

  return {
    type: action.type,
    command: action.command,
    ...(action.whenOffline ? { whenOffline: action.whenOffline } : {})
  };
}

export default function AutomationEditPage({ automationId, isNew = false }: AutomationEditPageProps) {
  const { t } = useTranslation('scripts');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [defaultValues, setDefaultValues] = useState<Partial<AutomationFormValues>>();
  usePageItemName(isNew ? undefined : defaultValues?.name);
  const [webhookUrl, setWebhookUrl] = useState<string>();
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
  const [sites, setSites] = useState<Site[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [scripts, setScripts] = useState<Script[]>([]);
  const storedTargets = useRef<Record<string, unknown> | null>(null);
  // Read once the automation's owner is known, or another organization's list
  // would call its channels unknown.
  const loadOwnerChannels = useCallback(() => loadChannels(storedOwnerOrgId), [storedOwnerOrgId]);
  const channels = useListLoad(loadOwnerChannels, !loading);
  const [softwareCatalog, setSoftwareCatalog] = useState<SoftwareCatalogItem[]>([]);
  // #13871: a save answered with warnings (a chosen group runs on no device)
  // stays on the page to show them instead of returning to the list.
  const [savedWarnings, setSavedWarnings] = useState<{ warnings: string[]; groupIds: string[] } | null>(null);

  // Ownership axis (#2133, mirrors software/ComplianceDashboard #2126):
  // partner-scope creators may own an automation partner-wide.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  // JWT claims exist only in the browser, so the server always renders the
  // claims-less (org-scope) markup. Reveal the partner-only owner selector after
  // mount so the first client render matches it and hydration stays clean (#12601).
  // The ownerScope default also feeds markup (partner-wide narrows the target
  // modes), so it is held at the server value until mount and the form is
  // remounted (key) with the real default; nothing is typed yet at that point.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const fetchAutomation = useCallback(async () => {
    if (!automationId || isNew) return;

    try {
      setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth(`/automations/${automationId}`);
      if (!response.ok) {
        throw new Error(stableT('automationEditPage.errors.fetch'));
      }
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
        : {};
      storedTargets.current = isPlainRecord(automation.notificationTargets) ? automation.notificationTargets : null;

      const notificationChannelIds = Array.isArray(notificationTargets.channelIds)
        ? notificationTargets.channelIds.filter((value: unknown): value is string => typeof value === 'string')
        : [];

      const notifyOnFailureChannelId = notificationChannelIds[0]
        ?? asString(automation.notifyOnFailureChannelId);

      const targetConfig = isPlainRecord(automation.conditions)
        ? automation.conditions as DeploymentTargetConfig
        : undefined;

      const formActions = Array.isArray(automation.actions)
        ? automation.actions.map(normalizeActionForForm)
        : [{ type: 'run_script' as const }];

      setDefaultValues({
        // orgId NULL = partner-wide (#2133). Only an explicit null counts: a
        // payload without the field is treated as org-owned.
        ownerScope: automation.orgId === null ? 'partner' : 'organization',
        name: asString(automation.name) ?? '',
        description: asString(automation.description),
        triggerType,
        cronExpression: asString(trigger.cronExpression) ?? asString(trigger.cron),
        eventType: asString(trigger.eventType) ?? asString(trigger.event),
        // #6367 W05c2: round-trip the stored filter untouched. Absent stays
        // absent so an automation with no filter never gains an empty `{}`.
        eventFilter: isPlainRecord(trigger.filter) ? trigger.filter : undefined,
        webhookSecret: asString(trigger.secret) ?? asString(trigger.webhookSecret),
        conditions: Array.isArray(automation.conditions) ? automation.conditions : [],
        targetConfig,
        actions: formActions,
        onFailure: (asString(automation.onFailure) ?? 'stop') as AutomationFormValues['onFailure'],
        notifyOnFailureChannelId
      });

      setWebhookUrl(asString(trigger.webhookUrl));
    } catch (err) {
      setError(err instanceof Error ? err.message : stableT('automationEditPage.errors.generic'));
    } finally {
      setLoading(false);
    }
  }, [automationId, isNew, stableT]);

  const fetchSites = useCallback(async () => {
    try {
      setSites(await fetchAllSites<Site>('/orgs/sites'));
    } catch {
      // Silently fail
    }
  }, []);

  const fetchGroups = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/groups');
      if (response.ok) {
        const data = await response.json();
        setGroups(data.data ?? data.groups ?? []);
      }
    } catch {
      // Silently fail
    }
  }, []);

  const fetchScripts = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/scripts');
      if (response.ok) {
        const data = await response.json();
        setScripts(data.data ?? data.scripts ?? []);
      }
    } catch {
      // Silently fail
    }
  }, []);

  const fetchSoftwareCatalog = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/software/catalog');
      if (response.ok) {
        const data = await response.json();
        setSoftwareCatalog(data.data ?? data.catalog ?? []);
      }
    } catch {
      // Silently fail
    }
  }, []);

  useEffect(() => {
    fetchAutomation();
    fetchSites();
    fetchGroups();
    fetchScripts();
    fetchSoftwareCatalog();
  }, [fetchAutomation, fetchSites, fetchGroups, fetchScripts, fetchSoftwareCatalog]);

  const handleSubmit = async (values: AutomationFormValues) => {
    setSaving(true);
    setError(undefined);

    try {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

      const trigger =
        values.triggerType === 'schedule'
          ? {
              type: 'schedule',
              cronExpression: values.cronExpression,
              timezone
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
                  secret: values.webhookSecret?.trim() || undefined
                }
              : {
                  type: 'manual'
                };

      const payload = {
        name: values.name,
        description: values.description,
        trigger,
        conditions: values.targetConfig ?? values.conditions,
        actions: values.actions.map(buildActionPayload),
        onFailure: values.onFailure,
        notificationTargets: values.onFailure === 'notify'
          ? failureTargetsPayload(storedTargets.current, values.notifyOnFailureChannelId || undefined)
          : undefined
      };

      if (isNew) {
        // ownerScope is create-only (#2133): ownership never changes after
        // creation, and the server rejects it on non-partner callers.
        Object.assign(payload, {
          enabled: true,
          // The API reads orgId from the body only (not ?orgId=), and 400s for a
          // multi-org partner without it. Partner-wide rows have no org.
          ...(values.ownerScope !== 'partner' && currentOrgId ? { orgId: currentOrgId } : {}),
          ...(isPartnerScope && values.ownerScope ? { ownerScope: values.ownerScope } : {})
        });
      }

      const url = isNew ? '/automations' : `/automations/${automationId}`;
      const method = isNew ? 'POST' : 'PUT';

      const warnings = await runAction({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(payload) }),
        parseSuccess: parseGroupTargetWarnings,
        errorFallback: t('automationEditPage.errors.save'),
        successMessage: t('common:states.saved'),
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
          return conversionErrorMessage(code);
        },
      });

      if (warnings.length > 0) {
        const target = payload.conditions as Partial<DeploymentTargetConfig> | undefined;
        setSavedWarnings({ warnings, groupIds: target?.type === 'groups' ? target.groupIds ?? [] : [] });
        return;
      }
      void navigateTo('/jobs');
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('automationEditPage.errors.generic') });
      setError(err instanceof Error ? err.message : t('automationEditPage.errors.generic'));
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    void navigateTo('/jobs');
  };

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
        { label: t('automationEditPage.breadcrumb.automations'), href: '/jobs' },
        { label: isNew ? t('automationEditPage.breadcrumb.new') : (defaultValues?.name || t('automationEditPage.breadcrumb.edit')) }
      ]} />
      <div className="flex items-center gap-4">
        <a
          href="/jobs"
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
          groupName={(id) => groups.find((group) => group.id === id)?.name}
          onDone={handleCancel}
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
          onCancel={handleCancel}
          defaultValues={isNew ? { ownerScope: mounted ? defaultOwnerScope : 'organization', ...defaultValues } : defaultValues}
          webhookUrl={webhookUrl}
          showOwnerScope={isNew && isPartnerScope && mounted}
          ownerOrgId={isNew ? currentOrgId ?? undefined : storedOwnerOrgId}
          submitLabel={isNew ? t('automationEditPage.actions.create') : t('automationEditPage.actions.saveChanges')}
          loading={saving}
          sites={sites}
          groups={groups}
          scripts={scripts}
          notificationChannels={channels.data}
          channelsLoaded={channels.status === 'success' && !channels.truncated}
          channelsNotice={
            <ListLoadNotice list={channels} failedText={t('automationForm.channels.loadFailed')} testId="automation-channels" />
          }
          softwareCatalog={softwareCatalog}
        />
      )}
    </div>
  );
}
