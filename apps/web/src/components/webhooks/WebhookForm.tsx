import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useForm, useFieldArray, Controller } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { Plus, Trash2, Sparkles, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '../../stores/auth';
import { useJwtClaims } from '../../lib/authScope';
import { CHIP_TONE } from '../shared/chipTones';

const createWebhookSchema = (t: (key: string) => string) => z
  .object({
    ownerScope: z.enum(['organization', 'partner']).optional(),
    name: z.string().min(1, t('longTail.webhooks.WebhookForm.validation.nameRequired')),
    url: z.string().url(t('longTail.webhooks.WebhookForm.validation.invalidUrl')).min(1, t('longTail.webhooks.WebhookForm.validation.urlRequired')),
    // At-least-one is enforced on submit against checked boxes + preserved
    // unlisted events together (#9693), so the schema can't require it.
    events: z.array(z.string()),
    payloadVersion: z.union([z.literal(1), z.literal(2)]),
    authType: z.enum(['hmac', 'bearer']),
    secret: z.string().optional(),
    bearerToken: z.string().optional(),
    enabled: z.boolean().optional(),
    headers: z
      .array(
        z.object({
          key: z.string().min(1, t('longTail.webhooks.WebhookForm.validation.headerKeyRequired')),
          value: z.string().optional()
        })
      )
      .optional()
  })
  .superRefine((values, ctx) => {
    if (values.authType === 'hmac' && !values.secret?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: t('longTail.webhooks.WebhookForm.validation.secretRequired'),
        path: ['secret']
      });
    }

    if (values.authType === 'bearer' && !values.bearerToken?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: t('longTail.webhooks.WebhookForm.validation.tokenRequired'),
        path: ['bearerToken']
      });
    }
  });

export type WebhookFormValues = z.infer<ReturnType<typeof createWebhookSchema>>;

type WebhookFormProps = {
  onSubmit?: (values: WebhookFormValues) => void | Promise<void>;
  onCancel?: () => void;
  defaultValues?: Partial<WebhookFormValues>;
  submitLabel?: string;
  loading?: boolean;
  isEditing?: boolean;
};

export const webhookEventOptions = [
  { value: 'device.online', label: 'Device Online', labelKey: 'longTail.webhooks.WebhookForm.events.deviceOnline.label', description: 'Triggered when a device connects.', descriptionKey: 'longTail.webhooks.WebhookForm.events.deviceOnline.description' },
  { value: 'device.offline', label: 'Device Offline', labelKey: 'longTail.webhooks.WebhookForm.events.deviceOffline.label', description: 'Triggered when a device disconnects.', descriptionKey: 'longTail.webhooks.WebhookForm.events.deviceOffline.description' },
  { value: 'device.reinstalled', label: 'Device Reinstalled', labelKey: 'longTail.webhooks.WebhookForm.events.deviceReinstalled.label', description: 'Triggered when a reinstalled machine is reattached to its existing device record.', descriptionKey: 'longTail.webhooks.WebhookForm.events.deviceReinstalled.description' },
  { value: 'device.reinstall_suspected', label: 'Possible Device Reinstall', labelKey: 'longTail.webhooks.WebhookForm.events.deviceReinstallSuspected.label', description: 'Triggered when a newly enrolled device looks like a reinstall of an existing, silent device record.', descriptionKey: 'longTail.webhooks.WebhookForm.events.deviceReinstallSuspected.description' },
  { value: 'alert.triggered', label: 'Alert Created', labelKey: 'longTail.webhooks.WebhookForm.events.alertCreated.label', description: 'Triggered when an alert is created.', descriptionKey: 'longTail.webhooks.WebhookForm.events.alertCreated.description' },
  { value: 'alert.resolved', label: 'Alert Resolved', labelKey: 'longTail.webhooks.WebhookForm.events.alertResolved.label', description: 'Triggered when an alert is resolved.', descriptionKey: 'longTail.webhooks.WebhookForm.events.alertResolved.description' },
  { value: 'alert.acknowledged', label: 'Alert Acknowledged', labelKey: 'longTail.webhooks.WebhookForm.events.alertAcknowledged.label', description: 'Triggered when an alert is acknowledged.', descriptionKey: 'longTail.webhooks.WebhookForm.events.alertAcknowledged.description' },
  { value: 'alert.suppressed', label: 'Alert Suppressed', labelKey: 'longTail.webhooks.WebhookForm.events.alertSuppressed.label', description: 'Triggered when an alert is suppressed.', descriptionKey: 'longTail.webhooks.WebhookForm.events.alertSuppressed.description' },
  { value: 'alert.escalated', label: 'Alert Escalated', labelKey: 'longTail.webhooks.WebhookForm.events.alertEscalated.label', description: 'Triggered when an escalation policy step fires for an alert that is still active.', descriptionKey: 'longTail.webhooks.WebhookForm.events.alertEscalated.description' },
  { value: 'script.completed', label: 'Script Completed', labelKey: 'longTail.webhooks.WebhookForm.events.scriptCompleted.label', description: 'Triggered when a script finishes.', descriptionKey: 'longTail.webhooks.WebhookForm.events.scriptCompleted.description' },
  { value: 'ticket.created', label: 'Ticket Created', labelKey: 'longTail.webhooks.WebhookForm.events.ticketCreated.label', description: 'Triggered when a ticket is created.', descriptionKey: 'longTail.webhooks.WebhookForm.events.ticketCreated.description' },
  { value: 'ticket.commented', label: 'Ticket Commented', labelKey: 'longTail.webhooks.WebhookForm.events.ticketCommented.label', description: 'Triggered when a comment or note is added to a ticket.', descriptionKey: 'longTail.webhooks.WebhookForm.events.ticketCommented.description' },
  { value: 'ticket.status_changed', label: 'Ticket Status Changed', labelKey: 'longTail.webhooks.WebhookForm.events.ticketStatusChanged.label', description: 'Triggered when a ticket changes status.', descriptionKey: 'longTail.webhooks.WebhookForm.events.ticketStatusChanged.description' },
  { value: 'ticket.updated', label: 'Ticket Updated', labelKey: 'longTail.webhooks.WebhookForm.events.ticketUpdated.label', description: 'Triggered when ticket fields are edited.', descriptionKey: 'longTail.webhooks.WebhookForm.events.ticketUpdated.description' },
  { value: 'ticket.assigned', label: 'Ticket Assigned', labelKey: 'longTail.webhooks.WebhookForm.events.ticketAssigned.label', description: 'Triggered when a ticket is assigned or unassigned.', descriptionKey: 'longTail.webhooks.WebhookForm.events.ticketAssigned.description' },
  { value: 'ticket.merged', label: 'Ticket Merged', labelKey: 'longTail.webhooks.WebhookForm.events.ticketMerged.label', description: 'Triggered when a ticket is merged into another ticket.', descriptionKey: 'longTail.webhooks.WebhookForm.events.ticketMerged.description' },
  { value: 'backup.sla_breach', label: 'Backup SLA Breach', labelKey: 'longTail.webhooks.WebhookForm.events.backupSlaBreach.label', description: 'Triggered when a device breaches a backup SLA that has "Alert on breach" on.', descriptionKey: 'longTail.webhooks.WebhookForm.events.backupSlaBreach.description' },
  { value: 'backup.seed_stalled', label: 'Backup Seeding Stalled', labelKey: 'longTail.webhooks.WebhookForm.events.backupSeedStalled.label', description: 'Triggered when the first full backup of a device stops making progress.', descriptionKey: 'longTail.webhooks.WebhookForm.events.backupSeedStalled.description' },
  { value: 'backup.seed_overdue', label: 'Backup Seeding Overdue', labelKey: 'longTail.webhooks.WebhookForm.events.backupSeedOverdue.label', description: 'Triggered when the first full backup of a device is not finished after its grace period.', descriptionKey: 'longTail.webhooks.WebhookForm.events.backupSeedOverdue.description' },
  { value: 'backup.verification_failed', label: 'Backup Verification Failed', labelKey: 'longTail.webhooks.WebhookForm.events.backupVerificationFailed.label', description: 'Triggered when a backup verification or test restore fails.', descriptionKey: 'longTail.webhooks.WebhookForm.events.backupVerificationFailed.description' },
  { value: 'migration.window_closed', label: 'Migration Window Closed', labelKey: 'longTail.webhooks.WebhookForm.events.migrationWindowClosed.label', description: 'Triggered once per organization when a ticket migration window closes, with the counts it imported.', descriptionKey: 'longTail.webhooks.WebhookForm.events.migrationWindowClosed.description' },
  { value: 'integration.health_opened', label: 'Connection health incident opened', labelKey: 'longTail.webhooks.WebhookForm.events.integrationHealthOpened.label', description: "Triggered when a health incident is opened for an organization's connection.", descriptionKey: 'longTail.webhooks.WebhookForm.events.integrationHealthOpened.description' },
  { value: 'integration.health_resolved', label: 'Connection health incident resolved', labelKey: 'longTail.webhooks.WebhookForm.events.integrationHealthResolved.label', description: 'Triggered when a connection health incident is resolved.', descriptionKey: 'longTail.webhooks.WebhookForm.events.integrationHealthResolved.description' }
];

// Registered events Breeze never publishes; must equal the API's
// NEVER_PUBLISHED_EVENT_TYPES (webhookEventOptions.contract.test.ts). Empty
// since alert.escalated gained a publisher (#10565).
export const NEVER_DELIVERED_EVENTS: readonly string[] = [];

const catalogEventValues = new Set<string>(webhookEventOptions.map(option => option.value));
export const ALL_EVENTS = '*';

const generateSecret = (length = 32) => {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const randomValues = new Uint32Array(length);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(randomValues);
  } else {
    for (let i = 0; i < length; i += 1) {
      randomValues[i] = Math.floor(Math.random() * chars.length);
    }
  }
  return Array.from(randomValues, value => chars[value % chars.length]).join('');
};

export default function WebhookForm({
  onSubmit,
  onCancel,
  defaultValues,
  submitLabel,
  loading,
  isEditing = false
}: WebhookFormProps) {
  const { t } = useTranslation(['common', 'integrations']);
  const claims = useJwtClaims();
  const canManagePartnerWide = useAuthStore(state => state.user?.canManagePartnerWide === true);
  const showOwnerScope = !isEditing && canManagePartnerWide
    && claims.status === 'resolved' && claims.claims.scope === 'partner';
  const resolvedSubmitLabel = submitLabel ?? t('longTail.webhooks.WebhookForm.defaultSubmitLabel');
  const webhookSchema = useMemo(() => createWebhookSchema(t), [t]);
  const {
    register,
    handleSubmit,
    control,
    setValue,
    setFocus,
    setError,
    watch,
    formState: { errors, isSubmitting }
  } = useForm<WebhookFormValues>({
    resolver: zodResolver(webhookSchema),
    defaultValues: {
      ownerScope: 'organization',
      name: '',
      url: '',
      events: [],
      payloadVersion: 2,
      authType: 'hmac',
      secret: '',
      bearerToken: '',
      enabled: true,
      headers: [],
      ...defaultValues
    }
  });

  // Subscribed events the checkbox list cannot represent ("*", events added
  // through the API). Kept out of the checkbox group (react-hook-form drops
  // unknown values from it) and merged back on submit so saving never silently
  // narrows a subscription (#9693).
  const [unlistedEvents, setUnlistedEvents] = useState<string[]>(() =>
    Array.from(new Set((defaultValues?.events ?? []).filter(event => !catalogEventValues.has(event))))
  );
  const hasAllEvents = unlistedEvents.includes(ALL_EVENTS);
  const hasNeverDeliveredEvents = unlistedEvents.some(event => NEVER_DELIVERED_EVENTS.includes(event));
  const neverDeliveredExplanationId = useId();
  const storedEvents = defaultValues?.events ?? [];
  const onlyNeverDelivered = storedEvents.length > 0
    && storedEvents.every(event => NEVER_DELIVERED_EVENTS.includes(event));

  const { fields, append, remove } = useFieldArray({
    control,
    name: 'headers'
  });
  // The bin that was pressed goes with its header. The focus goes to the row in
  // its place as a whole: a second Enter on a bin would remove that one too, and
  // in a field it would save the webhook.
  const headersRef = useRef<HTMLDivElement>(null);
  const removedHeader = useRef<number | null>(null);
  useEffect(() => {
    const index = removedHeader.current;
    if (index === null) return;
    removedHeader.current = null;
    const rows = headersRef.current?.querySelectorAll<HTMLElement>('[role="group"]');
    const next = rows?.[Math.min(index, rows.length - 1)] ?? headersRef.current?.querySelector('h3');
    next?.focus();
  }, [fields]);

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const authType = watch('authType');
  const enabled = watch('enabled') ?? true;

  const handleGenerateSecret = () => {
    const secret = generateSecret();
    setValue('secret', secret, { shouldDirty: true, shouldValidate: true });
    setFocus('secret');
  };

  const handleGenerateToken = () => {
    const token = generateSecret();
    setValue('bearerToken', token, { shouldDirty: true, shouldValidate: true });
    setFocus('bearerToken');
  };

  const handleToggleEnabled = () => {
    setValue('enabled', !enabled, { shouldDirty: true, shouldValidate: false });
  };

  return (
    <form
      onSubmit={handleSubmit(async values => {
        // react-hook-form can echo untouched default values (incl. unlisted ones
        // the user just removed), so only trust its value for catalog events.
        const checked = (values.events ?? []).filter(event => catalogEventValues.has(event));
        const events = Array.from(new Set([...checked, ...unlistedEvents]))
          .filter(event => !NEVER_DELIVERED_EVENTS.includes(event));
        if (events.length === 0) {
          setError('events', { type: 'custom', message: t('longTail.webhooks.WebhookForm.validation.eventRequired') });
          return;
        }
        await onSubmit?.({ ...values, events });
      })}
      className="space-y-6 rounded-lg border bg-card p-6 shadow-xs"
    >
      <input type="hidden" {...register('enabled')} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t('longTail.webhooks.WebhookForm.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('longTail.webhooks.WebhookForm.subtitle')}</p>
        </div>
        <button
          type="button"
          onClick={handleToggleEnabled}
          className={cn(
            'inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold transition',
            enabled
              ? CHIP_TONE.success
              : CHIP_TONE.neutral
          )}
        >
          <span className={cn('h-2 w-2 rounded-full', enabled ? 'bg-success' : 'bg-muted-foreground')} />
          {enabled ? t('common:states.enabled') : t('common:states.disabled')}
        </button>
      </div>

      {showOwnerScope && (
        <fieldset className="space-y-2 rounded-md border p-4" data-testid="webhook-owner" disabled={isLoading}>
          <legend className="px-1 text-sm font-medium">{t('longTail.webhooks.ownership.label')}</legend>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" value="partner" {...register('ownerScope')} data-testid="webhook-owner-partner" />
            {t('longTail.webhooks.ownership.allOrganizations')}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" value="organization" {...register('ownerScope')} data-testid="webhook-owner-org" />
            {t('longTail.webhooks.ownership.thisOrganizationOnly')}
          </label>
        </fieldset>
      )}

      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="webhook-name" className="text-sm font-medium">
            {t('longTail.webhooks.WebhookForm.fields.name')}
          </label>
          <input
            id="webhook-name"
            placeholder={t('longTail.webhooks.WebhookForm.placeholders.name')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('name')}
          />
          {errors.name && <p className="text-sm text-destructive">{errors.name.message}</p>}
        </div>

        <div className="space-y-2">
          <label htmlFor="webhook-url" className="text-sm font-medium">
            {t('longTail.webhooks.WebhookForm.fields.endpointUrl')}
          </label>
          <input
            id="webhook-url"
            placeholder={t('longTail.webhooks.WebhookForm.placeholders.endpointUrl')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('url')}
          />
          {errors.url && <p className="text-sm text-destructive">{errors.url.message}</p>}
        </div>
      </div>

      <div className="space-y-2">
        <label className="text-sm font-medium">{t('longTail.webhooks.WebhookForm.fields.events')}</label>
        {onlyNeverDelivered && (
          <p role="alert" data-testid="webhook-never-delivered-banner" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-foreground">
            {t('longTail.webhooks.WebhookForm.neverDelivered.banner')}
          </p>
        )}
        {unlistedEvents.length > 0 && (
          <div className="space-y-2 rounded-md border bg-muted/20 p-3">
            <p className="text-xs font-medium text-muted-foreground">
              {t('longTail.webhooks.WebhookForm.otherEvents.title')}
            </p>
            <div className="flex flex-wrap gap-2">
              {unlistedEvents.map(event => {
                const neverDelivered = NEVER_DELIVERED_EVENTS.includes(event);
                const label = event === ALL_EVENTS ? t('longTail.webhooks.WebhookForm.otherEvents.allEvents') : event;
                return (
                  <span
                    key={event}
                    data-testid={neverDelivered ? 'webhook-never-delivered-chip' : undefined}
                    aria-describedby={neverDelivered ? neverDeliveredExplanationId : undefined}
                    title={neverDelivered ? t('longTail.webhooks.WebhookForm.neverDelivered.explanation') : undefined}
                    className="inline-flex items-center gap-1 rounded-full border bg-background px-2.5 py-1 text-xs font-medium"
                  >
                    {label}
                    {neverDelivered && <span className="font-semibold">{t('longTail.webhooks.WebhookForm.neverDelivered.marker')}</span>}
                    <button
                      type="button"
                      aria-label={t('longTail.webhooks.WebhookForm.otherEvents.remove', { event: label })}
                      onClick={() => setUnlistedEvents(prev => prev.filter(item => item !== event))}
                      className="rounded-full p-0.5 hover:bg-muted"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                );
              })}
            </div>
            {hasNeverDeliveredEvents && (
              <p id={neverDeliveredExplanationId} data-testid="webhook-never-delivered-explanation" className="text-xs text-muted-foreground">
                {t('longTail.webhooks.WebhookForm.neverDelivered.explanation')}
              </p>
            )}
            {hasAllEvents && (
              <p className="text-xs text-muted-foreground">
                {t('longTail.webhooks.WebhookForm.otherEvents.allEventsHint')}
              </p>
            )}
          </div>
        )}
        <fieldset
          disabled={hasAllEvents}
          className={cn('grid gap-3 sm:grid-cols-2', hasAllEvents && 'opacity-50')}
        >
          {webhookEventOptions.map(option => (
            <label
              key={option.value}
              className={cn(
                'flex items-start gap-3 rounded-md border p-3 transition',
                'hover:bg-muted/40'
              )}
            >
              <input
                type="checkbox"
                value={option.value}
                className="mt-1 h-4 w-4 rounded border-border"
                {...register('events')}
              />
              <div>
                <p className="text-sm font-medium">{t(/* i18n-dynamic */ option.labelKey)}</p>
                <p className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ option.descriptionKey)}</p>
              </div>
            </label>
          ))}
        </fieldset>
        {errors.events && <p className="text-sm text-destructive">{errors.events.message}</p>}
      </div>

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">{t('longTail.webhooks.WebhookForm.payloadVersion.title')}</legend>
        <Controller
          control={control}
          name="payloadVersion"
          render={({ field }) => (
            <div className="grid gap-3 sm:grid-cols-2">
              {([2, 1] as const).map(version => (
                <label key={version} className="flex items-start gap-3 rounded-md border p-3 hover:bg-muted/40">
                  <input
                    type="radio"
                    data-testid={`webhook-payload-version-${version}`}
                    name={field.name}
                    value={version}
                    checked={field.value === version}
                    onChange={() => field.onChange(version)}
                    onBlur={field.onBlur}
                    ref={version === 2 ? field.ref : undefined}
                    className="mt-1 h-4 w-4"
                  />
                  <div>
                    <p className="text-sm font-medium">{t(/* i18n-dynamic */ `longTail.webhooks.WebhookForm.payloadVersion.v${version}.label`)}</p>
                    <p className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `longTail.webhooks.WebhookForm.payloadVersion.v${version}.description`)}</p>
                  </div>
                </label>
              ))}
            </div>
          )}
        />
      </fieldset>

      <div className="space-y-3 rounded-md border bg-muted/20 p-4">
        <div>
          <h3 className="text-sm font-semibold">{t('longTail.webhooks.WebhookForm.authentication.title')}</h3>
          <p className="text-xs text-muted-foreground">
            {t('longTail.webhooks.WebhookForm.authentication.subtitle')}
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-start gap-3 rounded-md border bg-background p-3 text-sm">
            <input
              type="radio"
              value="hmac"
              className="mt-1 h-4 w-4"
              {...register('authType')}
            />
            <div>
              <p className="text-sm font-medium">{t('longTail.webhooks.WebhookForm.authentication.hmac.title')}</p>
              <p className="text-xs text-muted-foreground">{t('longTail.webhooks.WebhookForm.authentication.hmac.description')}</p>
            </div>
          </label>
          <label className="flex items-start gap-3 rounded-md border bg-background p-3 text-sm">
            <input
              type="radio"
              value="bearer"
              className="mt-1 h-4 w-4"
              {...register('authType')}
            />
            <div>
              <p className="text-sm font-medium">{t('longTail.webhooks.WebhookForm.authentication.bearer.title')}</p>
              <p className="text-xs text-muted-foreground">{t('longTail.webhooks.WebhookForm.authentication.bearer.description')}</p>
            </div>
          </label>
        </div>
        {authType === 'hmac' ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="webhook-secret" className="text-sm font-medium">
                {t('longTail.webhooks.WebhookForm.fields.signingSecret')}
              </label>
              <button
                type="button"
                onClick={handleGenerateSecret}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <Sparkles className="h-3 w-3" />
                {t('longTail.webhooks.WebhookForm.actions.autoGenerate')}
              </button>
            </div>
            <input
              id="webhook-secret"
              type="text"
              placeholder={t('longTail.webhooks.WebhookForm.placeholders.signingSecret')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('secret')}
            />
            {errors.secret && <p className="text-sm text-destructive">{errors.secret.message}</p>}
            <p className="text-xs text-muted-foreground">
              {t('longTail.webhooks.WebhookForm.help.signingSecret')}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="webhook-token" className="text-sm font-medium">
                {t('longTail.webhooks.WebhookForm.fields.bearerToken')}
              </label>
              <button
                type="button"
                onClick={handleGenerateToken}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <Sparkles className="h-3 w-3" />
                {t('longTail.webhooks.WebhookForm.actions.autoGenerate')}
              </button>
            </div>
            <input
              id="webhook-token"
              type="text"
              placeholder={t('longTail.webhooks.WebhookForm.placeholders.bearerToken')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('bearerToken')}
            />
            {errors.bearerToken && (
              <p className="text-sm text-destructive">{errors.bearerToken.message}</p>
            )}
            <p className="text-xs text-muted-foreground">
              {t('longTail.webhooks.WebhookForm.help.bearerToken')}
            </p>
          </div>
        )}
      </div>

      <div ref={headersRef} className="space-y-3 rounded-md border bg-muted/20 p-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 tabIndex={-1} className="text-sm font-semibold">{t('longTail.webhooks.WebhookForm.headers.title')}</h3>
            <p className="text-xs text-muted-foreground">{t('longTail.webhooks.WebhookForm.headers.subtitle')}</p>
          </div>
          <button
            type="button"
            onClick={() => append({ key: '', value: '' })}
            className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
          >
            <Plus className="h-4 w-4" />
            {t('longTail.webhooks.WebhookForm.actions.addHeader')}
          </button>
        </div>

        {fields.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('longTail.webhooks.WebhookForm.headers.empty')}</p>
        ) : (
          <div className="space-y-2">
            {fields.map((field, index) => (
              <div
                key={field.id}
                role="group"
                aria-label={t('integrations:webhookForm.header', { number: index + 1 })}
                tabIndex={-1}
                className="flex items-center gap-2"
              >
                <input
                  aria-label={t('integrations:webhookForm.headerKey', { number: index + 1 })}
                  placeholder={t('longTail.webhooks.WebhookForm.placeholders.headerKey')}
                  className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register(`headers.${index}.key`)}
                />
                <input
                  aria-label={t('integrations:webhookForm.headerValue', { number: index + 1 })}
                  placeholder={t('longTail.webhooks.WebhookForm.placeholders.headerValue')}
                  className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register(`headers.${index}.value`)}
                />
                <button
                  type="button"
                  aria-label={watch(`headers.${index}.key`)
                    ? t('integrations:webhookForm.removeNamedHeader', { number: index + 1, name: watch(`headers.${index}.key`) })
                    : t('integrations:webhookForm.removeHeader', { number: index + 1 })}
                  onClick={() => {
                    removedHeader.current = index;
                    remove(index);
                  }}
                  className="flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted text-destructive"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
        <button
          type="button"
          onClick={onCancel}
          className="h-11 w-full rounded-md border bg-background text-sm font-medium text-foreground transition hover:bg-muted sm:w-auto sm:px-6"
        >
          {t('common:actions.cancel')}
        </button>
        <button
          type="submit"
          disabled={isLoading}
          className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto sm:px-6"
        >
          {isLoading ? t('common:states.saving') : resolvedSubmitLabel}
        </button>
      </div>
    </form>
  );
}
