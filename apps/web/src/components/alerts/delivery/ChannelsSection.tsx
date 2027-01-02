import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import NotificationChannelList, { type NotificationChannel } from '../NotificationChannelList';
import NotificationChannelForm, { type NotificationChannelFormValues } from '../NotificationChannelForm';
import { ActionError } from '../../../lib/runAction';
import { useCloseWhenSiteLimited } from '../../../lib/siteLimit';
import { fetchChannelRoutingImpact, runChannelDelete, runChannelSave, runChannelTest, type ChannelRoutingImpact, type EscalationPolicy, type RoutingRule } from './deliveryActions';
import { formSecretValue, isRedactedSecret } from '../../../lib/redactedSecret';
import { scrollWithinNearest } from '../../../lib/scrollWithin';
import { borrow } from '../../shared/states/StateRegion';
import PermissionFieldset from '../../settings/PermissionFieldset';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { Drawer } from '../../shared/Drawer';
import PermissionMissing from './PermissionMissing';
import { DiscardQuestion, LinkFailed } from './RecordFormParts';
import { useRecordForm } from './useDeliveryHash';

/** What the API says about a channel before it is deleted. `orgId` null: owned by the whole partner. */
type Owned = { id: string; name: string; isDefault?: boolean; orgId?: string | null; orgName?: string | null };
type ChannelUse = ChannelRoutingImpact & { escalation?: { policies: Owned[]; hidden: number } };

/** PagerDuty takes the key under either name, and uses `routingKey` when both are there. */
function pagerDutyKeyInUse(config: Record<string, unknown>): 'routingKey' | 'integrationKey' {
  return formSecretValue(config.routingKey).trim() ? 'routingKey' : 'integrationKey';
}

/** The API also takes one address as text, and the addresses under `to`. */
function storedRecipients(config: Record<string, unknown>): string[] {
  const stored = config.recipients || config.to;
  const list = (Array.isArray(stored) ? stored : [stored]).filter((value): value is string => typeof value === 'string');
  return list.length > 0 ? list : [''];
}

/** The settings that the form writes itself, for each type. `to` is the older name of `recipients`. */
const FORM_SETTINGS: Record<NotificationChannelFormValues['type'], readonly string[]> = {
  email: ['recipients', 'to'],
  slack: ['webhookUrl', 'channel'],
  teams: ['webhookUrl'],
  pagerduty: ['integrationKey', 'routingKey', 'severity'],
  webhook: ['url', 'method', 'headers', 'authType', 'authUsername', 'authPassword', 'authToken'],
  sms: ['phoneNumbers', 'from', 'messagingServiceSid'],
  pushover: ['token', 'user', 'device', 'sound', 'priority'],
};

/**
 * The stored settings that the form has no field for (a timeout, retries, a payload template). The API replaces
 * the whole configuration, so they are sent back as they came. A secret among them is left out: the API keeps a
 * stored secret that the request does not name, and it treats `headers` as secret on every type.
 */
function settingsWithoutField({ type, config }: NotificationChannel): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([name, value]) =>
    name !== 'headers' && !FORM_SETTINGS[type].includes(name) && !isRedactedSecret(value)));
}

/** The `id` of the page's routing section. */
const ROUTING_SECTION = 'delivery-routing';
function goToRouting(): void {
  const section = document.getElementById(ROUTING_SECTION);
  const target = section?.querySelector<HTMLElement>('h2') ?? section;
  if (!target) return;
  scrollWithinNearest(target, { block: 'start' });
  borrow(target, { tabindex: '-1' });
  target.focus({ preventScroll: true });
}

export default function ChannelsSection({ channels, routing, siteLimited = false, mayWrite = true, mayWriteUnknown = false, currentOrgId, isPartnerScope, defaultOwnerScope, onChanged, onUnauthorized }: {
  channels: NotificationChannel[];
  /** Every routing row and escalation policy that the person can see. Absent while one of the lists is not known, or may be incomplete. */
  routing?: { rules: readonly RoutingRule[]; policies: readonly EscalationPolicy[] };
  /** The person is limited to some sites: they see the channels, and change and test none. */
  siteLimited?: boolean;
  /** False for a person without the right to change alerts: they read what is there, in locked forms. */
  mayWrite?: boolean;
  /** Nobody knows yet whether they have it: nothing is offered, and no form opens. */
  mayWriteUnknown?: boolean;
  currentOrgId: string | null;
  isPartnerScope: boolean;
  defaultOwnerScope: 'organization' | 'partner';
  onChanged: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const { t } = useTranslation('alerts');
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<NotificationChannel | null>(null);
  // The channel whose form is open is in the address, so a link can open it.
  const form = useRecordForm('channel', id => channels.find(channel => channel.id === id));
  const editing = form.record;
  const mayChange = mayWrite && !siteLimited;
  const reading = !mayWrite && !mayWriteUnknown;
  const formOpen = !siteLimited && !mayWriteUnknown && ((creating && mayWrite) || editing !== null);
  const [dirty, setDirty] = useState(false);
  const [askingDiscard, setAskingDiscard] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [channelOwnerScope, setChannelOwnerScope] = useState<'organization' | 'partner'>('organization');
  // 'pending' and 'failed' keep the dialog from deleting silently before the routing check has answered (#12002).
  const [impact, setImpact] = useState<{ channelId: string; result: ChannelUse | 'pending' | 'failed' } | null>(null);
  const asked = useRef(0);
  // Only for a channel of an organization: a row of any organization can select one of the whole partner,
  // and the lists do not hold the rows of every organization.
  const selected = routing && new Set([
    ...routing.rules.flatMap((rule) => (rule.enabled ? rule.channelIds : [])),
    // Not proof that it gets alerts, but then it is not for us to say that it gets none.
    ...routing.policies.flatMap((policy) => (policy.inherited !== true && Array.isArray(policy.steps) ? policy.steps.flatMap((step) => step?.channelIds ?? []) : [])),
  ]);
  const getsNoAlerts = selected && !siteLimited
    ? (channel: NotificationChannel) => channel.enabled && !selected.has(channel.id) && channel.orgId !== null
    : undefined;
  const handleCreate = () => {
    setChannelOwnerScope(defaultOwnerScope);
    setError(undefined);
    setCreating(true);
  };

  const handleEdit = (channel: NotificationChannel) => {
    setError(undefined);
    form.open(channel.id);
  };

  const handleDelete = (channel: NotificationChannel) => {
    setError(undefined);
    setDeleting(channel);
    setImpact({ channelId: channel.id, result: 'pending' });
    const question = ++asked.current;
    void fetchChannelRoutingImpact(channel.id).then((data) => {
      // The answer to an earlier question must not replace the one on screen.
      if (question === asked.current) setImpact({ channelId: channel.id, result: data ?? 'failed' });
    });
  };
  const impactResult = impact && impact.channelId === deleting?.id ? impact.result : 'pending';
  const shownImpact = typeof impactResult === 'object' ? impactResult : null;
  const stopped = shownImpact?.escalation?.policies ?? [];
  const hiddenPolicies = shownImpact?.escalation?.hidden ?? 0;
  const uses: Owned[] = shownImpact ? [...shownImpact.emptied, ...shownImpact.reduced, ...stopped] : [];
  const severalOwners = currentOrgId === null || new Set(uses.map((use) => use.orgId)).size > 1;
  const names = (rows: Owned[]) => rows.map((row) => {
    const name = row.isDefault ? t('deliveryPage.routing.everythingElse') : row.name;
    const owner = row.orgId === null ? t('notificationChannelsPage.allOrganizations') : row.orgName;
    return severalOwners && owner ? `${name} (${owner})` : name;
  }).join(', ');

  const handleTest = async (channel: NotificationChannel) => {
    await runChannelTest(channel, {
      fetchChannels: onChanged,
      onUnauthorized,
    });
  };

  const closeForm = () => {
    setAskingDiscard(false);
    setCreating(false);
    setDirty(false);
    form.close();
  };
  useCloseWhenSiteLimited(siteLimited, creating || editing !== null || deleting !== null, () => {
    if (creating || editing) closeForm();
    setDeleting(null);
  });
  const { setUnsaved } = form;
  // What can be read stays open, as it is saved.
  useCloseWhenSiteLimited(reading, creating || dirty || askingDiscard || deleting !== null, () => {
    setDeleting(null);
    if (creating || form.left) { closeForm(); return; }
    setAskingDiscard(false); setDirty(false); setUnsaved(false);
  });
  const handleDirtyChange = useCallback((value: boolean) => {
    setDirty(value);
    setUnsaved(value && !creating);
  }, [creating, setUnsaved]);
  const requestClose = () => { if (dirty) setAskingDiscard(true); else closeForm(); };

  const transformFormToPayload = (values: NotificationChannelFormValues) => {
    const base = {
      name: values.name,
      type: values.type,
      enabled: values.enabled
    };

    let config: Record<string, unknown> = {};

    switch (values.type) {
      case 'email':
        config = {
          recipients: values.emailRecipients?.map(r => r.value.trim()).filter(Boolean) ?? []
        };
        break;
      case 'slack':
        config = {
          webhookUrl: values.slackWebhookUrl,
          channel: values.slackChannel
        };
        break;
      case 'teams':
        config = {
          webhookUrl: values.teamsWebhookUrl
        };
        break;
      case 'pagerduty':
        config = {
          // The name under which the channel holds the key it uses; the other one stays as it is stored.
          [creating || !editing ? 'integrationKey' : pagerDutyKeyInUse(editing.config)]: values.pagerdutyIntegrationKey,
          severity: values.pagerdutySeverity
        };
        break;
      case 'webhook':
        config = {
          url: values.webhookUrl,
          method: values.webhookMethod,
          // The form models headers as a repeatable [{key,value}] list, but the
          // API requires a Record<string,string> and rejects anything else with
          // "Headers must be an object" — so every webhook channel save 400'd.
          // Convert at the boundary rather than reshaping the field array,
          // which is the right UI model for add/remove rows.
          headers: Object.fromEntries(
            (values.webhookHeaders ?? []).filter(h => h.key).map(h => [h.key, h.value])
          ),
          authType: values.webhookAuthType,
          authUsername: values.webhookAuthUsername,
          authPassword: values.webhookAuthPassword,
          authToken: values.webhookAuthToken
        };
        break;
      case 'sms':
        config = {
          phoneNumbers: values.smsPhoneNumbers
            ?.map(p => p.value.trim())
            .filter(v => v) ?? []
        };
        if (values.smsFrom?.trim()) {
          config.from = values.smsFrom.trim();
        }
        if (values.smsMessagingServiceSid?.trim()) {
          config.messagingServiceSid = values.smsMessagingServiceSid.trim();
        }
        break;
      case 'pushover':
        config = {
          user: values.pushoverUser?.trim() ?? ''
        };
        if (values.pushoverToken?.trim()) {
          config.token = values.pushoverToken.trim();
        } else if (!creating) {
          // The server restores a secret that is left out; empty means that the token of the partner is used.
          config.token = '';
        }
        if (values.pushoverDevice?.trim()) {
          config.device = values.pushoverDevice.trim();
        }
        if (values.pushoverSound?.trim()) {
          config.sound = values.pushoverSound.trim();
        }
        if (typeof values.pushoverPriority === 'number') {
          config.priority = values.pushoverPriority;
        }
        break;
    }

    if (!creating && editing) config = { ...settingsWithoutField(editing), ...config };

    // Per-channel templates
    const templates: Record<string, string> = {};
    if (values.templateTriggered?.trim()) {
      templates.alert_triggered = values.templateTriggered.trim();
    }
    if (values.templateResolved?.trim()) {
      templates.alert_resolved = values.templateResolved.trim();
    }

    // Always sent, even when empty, so clearing both fields clears the stored
    // templates (#14411).
    return { ...base, config, templates };
  };

  const transformChannelToForm = (channel: NotificationChannel): Partial<NotificationChannelFormValues> => {
    const base: Partial<NotificationChannelFormValues> = {
      name: channel.name,
      type: channel.type,
      enabled: channel.enabled
    };

    // Per-channel templates
    const channelTemplates = (channel as NotificationChannel & { templates?: Record<string, string> }).templates;
    if (channelTemplates) {
      base.templateTriggered = channelTemplates.alert_triggered ?? '';
      base.templateResolved = channelTemplates.alert_resolved ?? '';
    }

    const config = channel.config;
    // Secret keys arrive as redaction markers, never strings; formSecretValue
    // maps them to the masked string the API reads as "keep what is stored"
    // (#4983). Which keys are secret: `secretKeysForType` in
    // apps/api/src/services/notificationChannelSecrets.ts.

    switch (channel.type) {
      case 'email':
        base.emailRecipients = storedRecipients(config).map(value => ({ value }));
        break;
      case 'slack':
        base.slackWebhookUrl = formSecretValue(config.webhookUrl);
        base.slackChannel = config.channel as string;
        break;
      case 'teams':
        base.teamsWebhookUrl = formSecretValue(config.webhookUrl);
        break;
      case 'pagerduty':
        base.pagerdutyIntegrationKey = formSecretValue(config[pagerDutyKeyInUse(config)]);
        base.pagerdutySeverity = config.severity as 'critical' | 'error' | 'warning' | 'info';
        break;
      case 'webhook':
        base.webhookUrl = formSecretValue(config.url);
        base.webhookMethod = config.method as 'POST' | 'PUT' | 'PATCH';
        // Mirror of the outbound conversion. The array branch is kept because
        // any channel saved before the fix — or hand-written via the API —
        // may still carry the old shape.
        // Every header value is secret, so each one is a redaction marker too.
        base.webhookHeaders = Array.isArray(config.headers)
          ? (config.headers as { key: string; value: unknown }[]).map(({ key, value }) => ({
              key,
              value: formSecretValue(value),
            }))
          : config.headers && typeof config.headers === 'object'
            ? Object.entries(config.headers as Record<string, unknown>).map(([key, value]) => ({
                key,
                value: formSecretValue(value),
              }))
            : [];
        base.webhookAuthType = config.authType as NotificationChannelFormValues['webhookAuthType'];
        base.webhookAuthUsername = config.authUsername as string;
        base.webhookAuthPassword = formSecretValue(config.authPassword);
        base.webhookAuthToken = formSecretValue(config.authToken);
        break;
      case 'sms':
        base.smsPhoneNumbers = Array.isArray(config.phoneNumbers)
          ? (config.phoneNumbers as string[]).map(v => ({ value: v }))
          : [{ value: '' }];
        base.smsFrom = config.from as string;
        base.smsMessagingServiceSid = config.messagingServiceSid as string;
        break;
      case 'pushover':
        base.pushoverToken = formSecretValue(config.token);
        base.pushoverUser = formSecretValue(config.user);
        base.pushoverDevice = (config.device as string) ?? '';
        base.pushoverSound = (config.sound as string) ?? '';
        if (typeof config.priority === 'number') {
          base.pushoverPriority = config.priority as -2 | -1 | 0 | 1 | 2;
        }
        break;
    }

    return base;
  };


  const handleSubmit = async (values: NotificationChannelFormValues) => {
    setSubmitting(true);
    setError(undefined);

    const payload = transformFormToPayload(values);
    const isCreate = creating;
    const url = isCreate ? '/alerts/channels' : `/alerts/channels/${editing?.id}`;
    const method = isCreate ? 'POST' : 'PUT';
    const partnerWideCreate = isCreate && isPartnerScope && channelOwnerScope === 'partner';
    const requestPayload = partnerWideCreate
      ? { ...payload, ownerScope: 'partner' }
      : isCreate && currentOrgId
        ? { ...payload, orgId: currentOrgId }
        : payload;

    try {
      await runChannelSave(
        { url, method, payload: requestPayload, channelName: values.name, isCreate },
        { onUnauthorized }
      );
      await onChanged();
      closeForm();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        setError(err instanceof Error ? err.message : t('notificationChannelsPage.genericError'));
      }
      // ActionError non-401: runAction already toasted
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleting) return;

    setSubmitting(true);
    try {
      await runChannelDelete(deleting, { onUnauthorized });
      await onChanged();
      setDeleting(null);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        setError(err instanceof Error ? err.message : t('notificationChannelsPage.genericError'));
      }
      // ActionError non-401: runAction already toasted
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="space-y-4" data-testid="delivery-channels">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">{t('deliveryPage.sections.channels')}</h2>
        {mayChange && <button type="button" onClick={handleCreate} data-testid="delivery-new-channel"
          className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          <Plus className="h-4 w-4" />{t('notificationChannelsPage.newChannel')}
        </button>}
      </div>
      <p className="text-sm text-muted-foreground">{t('notificationChannelsPage.newChannelsRequireRouting')}</p>
      {error && !formOpen && !deleting && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
      )}
      {/* The notice of the page says why a link opens no form for a person limited to some sites. */}
      {form.missing && !creating && !siteLimited && <LinkFailed testId="channel-link-failed" message={t('deliveryPage.channelLinkFailed')} />}
      <NotificationChannelList channels={channels} getsNoAlerts={getsNoAlerts} onGoToRouting={goToRouting}
        {...(!mayChange ? {} : { onEdit: handleEdit, onDelete: handleDelete, onTest: handleTest, onCreate: handleCreate })} />
      <Drawer
        open={formOpen} onClose={requestClose} closeDisabled={submitting} width="max-w-3xl" dataTestId="channel-drawer"
        title={reading ? t('deliveryPage.actions.viewNamed', { name: editing?.name ?? '' }) : creating ? t('notificationChannelsPage.createNotificationChannel') : t('notificationChannelsPage.editNotificationChannel')}
      >
        <PermissionFieldset allowed={mayWrite} note={false} className="contents">
        <NotificationChannelForm
          key={creating ? 'new' : `${reading ? 'view' : 'edit'}-${editing?.id}`}
          onSubmit={handleSubmit}
          onCancel={requestClose}
          onDirtyChange={handleDirtyChange}
          defaultValues={!creating && editing ? transformChannelToForm(editing) : undefined}
          submitLabel={creating ? t('notificationChannelsPage.createChannel') : t('common:actions.save')}
          loading={submitting}
          typeLocked={!creating}
          lead={<>
            {reading && <PermissionMissing />}
            {error && <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
            {/* Ownership scope — partner-scope creators only, create-only (#2130) */}
            {creating && isPartnerScope && (
              <fieldset className="space-y-2 rounded-md border p-4" data-testid="notification-channel-owner">
                <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">{t('notificationChannelsPage.scope')}</legend>
                {(['partner', 'organization'] as const).map(scope => (
                  <label key={scope} className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      checked={channelOwnerScope === scope}
                      onChange={() => setChannelOwnerScope(scope)}
                      data-testid={`notification-channel-owner-${scope === 'partner' ? 'partner' : 'org'}`}
                    />
                    {scope === 'partner' ? t('notificationChannelsPage.allOrganizations') : t('notificationChannelsPage.thisOrganizationOnly')}
                  </label>
                ))}
              </fieldset>
            )}
          </>}
        />
        </PermissionFieldset>
      </Drawer>
      <DiscardQuestion
        title={t('deliveryPage.discardTitle')} testId="channel-discard" unsaved={formOpen && dirty}
        open={askingDiscard || form.left} onDiscard={closeForm}
        onStay={() => { setAskingDiscard(false); if (form.left) form.stay(); }}
      />
      <ConfirmDialog
        open={mayChange && deleting !== null} onClose={() => setDeleting(null)} onConfirm={() => void handleConfirmDelete()}
        isLoading={submitting} confirmDisabled={impactResult === 'pending'}
        dialogTestId="channel-delete-dialog" confirmTestId="channel-delete-confirm"
        title={t('notificationChannelsPage.deleteNotificationChannel')} confirmLabel={t('common:actions.delete')}
        message={t('notificationChannelsPage.deleteChannelConfirm', { name: deleting?.name ?? '' })}
      >
        {(shownImpact || impactResult === 'failed' || error) && <div className="space-y-2 text-sm">
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {shownImpact && shownImpact.emptied.length > 0 && (
            <p data-testid="channel-delete-emptied-rules" className="font-medium text-warning-ink">
              {t('notificationChannelsPage.deleteEmptiesRoutingRules', { count: shownImpact.emptied.length, names: names(shownImpact.emptied) })}
            </p>
          )}
          {impactResult === 'failed' && (
            <p data-testid="channel-delete-impact-failed" className="font-medium text-warning-ink">
              {t('notificationChannelsPage.deleteRoutingImpactFailed')}
            </p>
          )}
          {shownImpact && shownImpact.reduced.length > 0 && (
            <p data-testid="channel-delete-reduced-rules" className="text-muted-foreground">
              {t('notificationChannelsPage.deleteReducesRoutingRules', { count: shownImpact.reduced.length, names: names(shownImpact.reduced) })}
            </p>
          )}
          {shownImpact?.hiddenRules ? (
            <p data-testid="channel-delete-hidden-rules" className="text-muted-foreground">
              {t('notificationChannelsPage.deleteHiddenRules', { count: shownImpact.hiddenRules })}
            </p>
          ) : null}
          {stopped.length > 0 && (
            <p data-testid="channel-delete-policies" className="font-medium text-warning-ink">
              {t('notificationChannelsPage.deleteStopsPolicies', { count: stopped.length, names: names(stopped) })}
            </p>
          )}
          {hiddenPolicies > 0 && (
            <p data-testid="channel-delete-hidden-policies" className="text-muted-foreground">
              {t('notificationChannelsPage.deleteHiddenPolicies', { count: hiddenPolicies })}
            </p>
          )}
        </div>}
      </ConfirmDialog>
    </section>
  );
}
