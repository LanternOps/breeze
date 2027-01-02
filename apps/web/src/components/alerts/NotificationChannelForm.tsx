import { useEffect, useMemo, useRef, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import '../../lib/i18n';
import { useForm, useFieldArray, Controller } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { Plus, Trash2, Mail, MessageSquare, Bell, Webhook, Phone, Smartphone } from 'lucide-react';
import { NOTIFICATION_CHANNEL_TYPES } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { isValidEmail } from '@/lib/email';
import PermissionFieldset from '../settings/PermissionFieldset';
import type { NotificationChannelType } from './NotificationChannelList';

const E164_PHONE_REGEX = /^\+[1-9]\d{1,14}$/;

const createNotificationChannelSchema = (t: TFunction<'alerts'>) => z.object({
  name: z.string().min(1, t('notificationChannelForm.validation.channelNameRequired')),
  type: z.enum(NOTIFICATION_CHANNEL_TYPES),
  enabled: z.boolean(),
  // Config fields (validated conditionally based on type)
  emailRecipients: z.array(z.object({ value: z.string() })).optional(),
  slackWebhookUrl: z.string().optional(),
  slackChannel: z.string().optional(),
  teamsWebhookUrl: z.string().optional(),
  pagerdutyIntegrationKey: z.string().optional(),
  pagerdutySeverity: z.enum(['critical', 'error', 'warning', 'info']).optional(),
  webhookUrl: z.string().optional(),
  webhookMethod: z.enum(['POST', 'PUT', 'PATCH']).optional(),
  webhookHeaders: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
  webhookAuthType: z.enum(['none', 'basic', 'bearer', 'api_key']).optional(),
  webhookAuthUsername: z.string().optional(),
  webhookAuthPassword: z.string().optional(),
  webhookAuthToken: z.string().optional(),
  smsPhoneNumbers: z.array(z.object({ value: z.string().trim() })).optional(),
  smsFrom: z.string().optional(),
  smsMessagingServiceSid: z.string().optional(),
  pushoverToken: z.string().optional(),
  pushoverUser: z.string().optional(),
  pushoverDevice: z.string().optional(),
  pushoverPriority: z.union([z.literal(-2), z.literal(-1), z.literal(0), z.literal(1), z.literal(2)]).optional(),
  pushoverSound: z.string().optional(),
  // Per-channel templates
  templateTriggered: z.string().optional(),
  templateResolved: z.string().optional(),
}).superRefine((data, ctx) => {
  // The address or the key without which the server refuses the channel.
  const required = ({
    slack: ['slackWebhookUrl', t('notificationChannelForm.validation.webhookUrlRequired')],
    teams: ['teamsWebhookUrl', t('notificationChannelForm.validation.webhookUrlRequired')],
    webhook: ['webhookUrl', t('notificationChannelForm.validation.urlRequired')],
    pagerduty: ['pagerdutyIntegrationKey', t('notificationChannelForm.validation.integrationKeyRequired')],
  } as const)[data.type as 'slack' | 'teams' | 'webhook' | 'pagerduty'];
  if (required && !data[required[0]]?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [required[0]], message: required[1] });
  }

  if (data.type === 'webhook') {
    const signIn = data.webhookAuthType === 'bearer'
      ? [['webhookAuthToken', t('notificationChannelForm.validation.tokenRequired')]] as const
      : data.webhookAuthType === 'basic'
        ? [
          ['webhookAuthUsername', t('notificationChannelForm.validation.usernameRequired')],
          ['webhookAuthPassword', t('notificationChannelForm.validation.passwordRequired')],
        ] as const
        : [];
    for (const [field, message] of signIn) {
      if (!data[field]?.trim()) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    }
  }

  if (data.type === 'pushover') {
    if (data.pushoverUser && data.pushoverUser.length > 30) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pushoverUser'],
        message: t('notificationChannelForm.validation.userKeyTooLong')
      });
    }
    if (data.pushoverToken && data.pushoverToken.length > 30) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pushoverToken'],
        message: t('notificationChannelForm.validation.tokenTooLong')
      });
    }
    if (data.pushoverDevice && data.pushoverDevice.length > 25) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pushoverDevice'],
        message: t('notificationChannelForm.validation.deviceNameTooLong')
      });
    }
  }

  if (data.type === 'email') {
    const recipients = (data.emailRecipients || [])
      .map((entry) => entry.value.trim())
      .filter(Boolean);

    if (recipients.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['emailRecipients'],
        message: t('notificationChannelForm.validation.emailRequired')
      });
    } else if (!recipients.every(isValidEmail)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['emailRecipients'],
        message: t('notificationChannelForm.validation.allEmailFormat')
      });
    }
  }

  if (data.type !== 'sms') {
    return;
  }

  const phoneNumbers = (data.smsPhoneNumbers || [])
    .map((entry) => entry.value.trim())
    .filter(Boolean);

  if (phoneNumbers.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['smsPhoneNumbers'],
      message: t('notificationChannelForm.validation.phoneRequired')
    });
    return;
  }

  let hasInvalidPhoneNumber = false;
  for (const [index, phoneNumber] of phoneNumbers.entries()) {
    if (!E164_PHONE_REGEX.test(phoneNumber)) {
      hasInvalidPhoneNumber = true;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['smsPhoneNumbers', index, 'value'],
        message: t('notificationChannelForm.validation.phoneFormat')
      });
    }
  }

  if (hasInvalidPhoneNumber) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['smsPhoneNumbers'],
      message: t('notificationChannelForm.validation.allPhoneFormat')
    });
  }

  const smsFrom = data.smsFrom?.trim();
  if (smsFrom && !E164_PHONE_REGEX.test(smsFrom)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['smsFrom'],
      message: t('notificationChannelForm.validation.fromPhoneFormat')
    });
  }
});

export type NotificationChannelFormValues = z.infer<ReturnType<typeof createNotificationChannelSchema>>;

type NotificationChannelFormProps = {
  onSubmit?: (values: NotificationChannelFormValues) => void | Promise<void>;
  onCancel?: () => void;
  defaultValues?: Partial<NotificationChannelFormValues>;
  submitLabel?: string;
  loading?: boolean;
  /** A stored channel: the API cannot change its type. */
  typeLocked?: boolean;
  /** To read only: every field is locked, and there is no Save. */
  readOnly?: boolean;
  /** Shown above the fields, inside the part that scrolls. */
  lead?: ReactNode;
  /** Says whether something was typed that is not saved. */
  onDirtyChange?: (dirty: boolean) => void;
};

const channelTypeOptions: { value: NotificationChannelType; icon: typeof Mail }[] = [
  { value: 'email', icon: Mail },
  { value: 'slack', icon: MessageSquare },
  { value: 'teams', icon: MessageSquare },
  { value: 'pagerduty', icon: Bell },
  { value: 'webhook', icon: Webhook },
  { value: 'sms', icon: Phone },
  { value: 'pushover', icon: Smartphone }
];

type Fault = { message?: string } | undefined;
const invalid = (id: string, error: Fault) => (error ? { 'aria-invalid': true, 'aria-describedby': `${id}-error` } : {});
/** The region is there before its message, so the message is read out; empty, it takes back the gap its parent gives it. */
function FieldFault({ id, error }: { id: string; error: Fault }) {
  return (
    <div role="alert" className="empty:-mt-2">
      {error?.message && <p id={`${id}-error`} className="text-sm text-destructive">{error.message}</p>}
    </div>
  );
}

/** The rows that an error of the whole list is about: every wrong one, or the first when all are empty. */
function wrongRows(values: string[], error: Fault, valid: (value: string) => boolean): boolean[] {
  const filled = values.map((value) => value.trim());
  if (!error?.message) return filled.map(() => false);
  if (filled.every((value) => value === '')) return filled.map((_, index) => index === 0);
  return filled.map((value) => value !== '' && !valid(value));
}

export default function NotificationChannelForm({
  onSubmit,
  onCancel,
  defaultValues,
  submitLabel,
  loading,
  typeLocked = false,
  readOnly = false,
  lead,
  onDirtyChange
}: NotificationChannelFormProps) {
  const { t } = useTranslation('alerts');
  const notificationChannelSchema = useMemo(() => createNotificationChannelSchema(t), [t]);
  const {
    register,
    handleSubmit,
    control,
    watch,
    clearErrors,
    formState: { errors, isSubmitting, isDirty, submitCount }
  } = useForm<NotificationChannelFormValues>({
    resolver: zodResolver(notificationChannelSchema),
    // It knows no field for an error of a whole list; the effect below does.
    shouldFocusError: false,
    defaultValues: {
      name: '',
      type: 'email',
      enabled: true,
      emailRecipients: [{ value: '' }],
      slackWebhookUrl: '',
      slackChannel: '',
      teamsWebhookUrl: '',
      pagerdutyIntegrationKey: '',
      pagerdutySeverity: 'error',
      webhookUrl: '',
      webhookMethod: 'POST',
      webhookHeaders: [],
      webhookAuthType: 'none',
      webhookAuthUsername: '',
      webhookAuthPassword: '',
      webhookAuthToken: '',
      smsPhoneNumbers: [{ value: '' }],
      smsFrom: '',
      smsMessagingServiceSid: '',
      pushoverToken: '',
      pushoverUser: '',
      pushoverDevice: '',
      pushoverPriority: 0,
      pushoverSound: '',
      templateTriggered: '',
      templateResolved: '',
      // A field the channel does not have keeps the default above: `undefined` would count as a change.
      ...Object.fromEntries(Object.entries(defaultValues ?? {}).filter(([, value]) => value != null))
    }
  });

  const {
    fields: emailFields,
    append: appendEmail,
    remove: removeEmail
  } = useFieldArray({
    control,
    name: 'emailRecipients'
  });

  const {
    fields: headerFields,
    append: appendHeader,
    remove: removeHeader
  } = useFieldArray({
    control,
    name: 'webhookHeaders'
  });

  const {
    fields: smsFields,
    append: appendSms,
    remove: removeSms
  } = useFieldArray({
    control,
    name: 'smsPhoneNumbers'
  });

  useEffect(() => { onDirtyChange?.(isDirty); }, [isDirty, onDirtyChange]);

  const watchType = watch('type');
  const watchAuthType = watch('webhookAuthType');

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);

  // Once the errors are drawn, the focus goes to the first wrong field.
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (submitCount > 0) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [submitCount]);
  // A ref: the second of two quick presses runs before a render.
  const sending = useRef(false);

  const emails = (watch('emailRecipients') ?? []).map((entry) => entry.value);
  const phones = (watch('smsPhoneNumbers') ?? []).map((entry) => entry.value);
  const headerKeys = (watch('webhookHeaders') ?? []).map((entry) => entry.key);
  // react-hook-form files an error on the array itself under `.root`, not `.message`.
  const emailFault = errors.emailRecipients?.root;
  const phoneFault = errors.smsPhoneNumbers?.root;
  const wrongEmails = wrongRows(emails, emailFault, isValidEmail);
  const wrongPhones = wrongRows(phones, phoneFault, (value) => E164_PHONE_REGEX.test(value));
  // It would keep that error until the next Save, also once every row is right.
  const emailsRight = emailFault !== undefined && !wrongEmails.includes(true);
  const phonesRight = phoneFault !== undefined && !wrongPhones.includes(true);
  useEffect(() => {
    if (emailsRight) clearErrors('emailRecipients');
    if (phonesRight) clearErrors('smsPhoneNumbers');
  }, [emailsRight, phonesRight, clearErrors]);

  // Only the rows of one type are drawn at a time.
  const addRowRef = useRef<HTMLButtonElement>(null);
  /**
   * Removes a row after the focus went to the row that takes its place, or to the one before.
   * After a press by mouse or touch it goes to the Add button: a field would open the on-screen keyboard.
   */
  const removeRow = (event: MouseEvent<HTMLButtonElement>, remove: () => void) => {
    const pressed = event.detail > 0;
    const row = event.currentTarget.parentElement;
    const field = pressed ? null : (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector('input');
    (field ?? addRowRef.current)?.focus({ preventScroll: pressed });
    remove();
  };

  return (
    <form
      ref={formRef}
      onSubmit={(event) => {
        event.preventDefault();
        if (readOnly || loading || sending.current) return;
        sending.current = true;
        void handleSubmit(async values => {
          await onSubmit?.(values);
        })(event).finally(() => { sending.current = false; });
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div
        className="flex-1 space-y-6 overflow-y-auto px-5 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        // No locked field takes the focus: without a stop here the keyboard could not scroll.
        {...(readOnly ? { tabIndex: 0, role: 'region', 'aria-label': defaultValues?.name ?? '' } : {})}
      >
      {lead}
      <PermissionFieldset allowed={!readOnly} note={false} className="space-y-6">
      {/* Basic Information */}
      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="channel-name" className="text-sm font-medium">
            {t('notificationChannelForm.channelName')}
          </label>
          <input
            id="channel-name"
            placeholder={t('notificationChannelForm.productionAlerts')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register('name')}
            {...invalid('channel-name', errors.name)}
          />
          <FieldFault id="channel-name" error={errors.name} />
        </div>

        <div className="space-y-2">
          <label className="text-sm font-medium">{t('notificationChannelForm.enabled')}</label>
          <Controller
            name="enabled"
            control={control}
            render={({ field }) => (
              <label className="flex items-center gap-2 h-10 cursor-pointer">
                <input
                  type="checkbox"
                  checked={field.value}
                  onChange={e => field.onChange(e.target.checked)}
                  className="h-4 w-4 rounded border-border"
                />
                <span className="text-sm">{t('notificationChannelForm.enableThisNotificationChannel')}</span>
              </label>
            )}
          />
        </div>
      </div>

      {/* Channel Type Selection */}
      <div className="space-y-2">
        <label className="text-sm font-medium">{t('notificationChannelForm.channelType')}</label>
        {typeLocked && <p id="channel-type-locked" className="text-sm text-muted-foreground">{t('notificationChannelForm.channelTypeLocked')}</p>}
        <Controller
          name="type"
          control={control}
          render={({ field }) => (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {channelTypeOptions.map(opt => {
                const Icon = opt.icon;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => field.onChange(opt.value)}
                    disabled={typeLocked}
                    aria-pressed={field.value === opt.value}
                    aria-describedby={typeLocked ? 'channel-type-locked' : undefined}
                    className={cn(
                      'flex items-start gap-3 rounded-lg border p-4 text-left transition',
                      field.value === opt.value
                        ? 'border-primary bg-primary/5'
                        : 'border-input enabled:hover:bg-muted disabled:opacity-50'
                    )}
                  >
                    <div
                      className={cn(
                        'flex h-10 w-10 items-center justify-center rounded-lg',
                        field.value === opt.value ? 'bg-primary/20' : 'bg-muted'
                      )}
                    >
                      <Icon className="h-5 w-5" />
                    </div>
                    <div>
                      <p className="text-sm font-medium">{t(/* i18n-dynamic */ `notificationChannelForm.channelTypeOption.${opt.value}.label`)}</p>
                      <p className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `notificationChannelForm.channelTypeOption.${opt.value}.description`)}</p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        />
      </div>

      {/* Email Configuration */}
      {watchType === 'email' && (
        <div className="rounded-md border bg-muted/20 p-4">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold">{t('notificationChannelForm.emailConfiguration')}</h3>
            <button
              ref={addRowRef}
              type="button"
              onClick={() => appendEmail({ value: '' })}
              className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              {t('notificationChannelForm.addRecipient')}
            </button>
          </div>
          <div className="space-y-3">
            {emailFields.map((field, index) => (
              <div key={field.id} className="flex items-center gap-2">
                <input
                  placeholder={t('notificationChannelForm.emailExampleCom')}
                  className="h-10 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  aria-label={t('notificationChannelForm.recipientNumber', { number: index + 1 })}
                  {...register(`emailRecipients.${index}.value`)}
                  {...(wrongEmails[index] ? invalid('email-recipients', emailFault) : {})}
                />
                {emailFields.length > 1 && (
                  <button
                    type="button"
                    onClick={(event) => removeRow(event, () => removeEmail(index))}
                    aria-label={t('notificationChannelForm.removeNamed', { name: emails[index]?.trim() || t('notificationChannelForm.recipientNumber', { number: index + 1 }) })}
                    className="flex h-10 w-10 items-center justify-center rounded-md hover:bg-muted text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="mt-2"><FieldFault id="email-recipients" error={emailFault} /></div>
        </div>
      )}

      {/* Slack Configuration */}
      {watchType === 'slack' && (
        <div className="rounded-md border bg-muted/20 p-4">
          <h3 className="text-sm font-semibold mb-4">{t('notificationChannelForm.slackConfiguration')}</h3>
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="slack-webhook" className="text-sm font-medium">
                {t('notificationChannelForm.webhookUrl')}
              </label>
              <input
                id="slack-webhook"
                placeholder={t('notificationChannelForm.httpsHooksSlackComServices')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('slackWebhookUrl')}
                {...invalid('slack-webhook', errors.slackWebhookUrl)}
              />
              <FieldFault id="slack-webhook" error={errors.slackWebhookUrl} />
              <p className="text-xs text-muted-foreground">
                {t('notificationChannelForm.createASlackIncomingWebhookAndPaste')}
              </p>
            </div>
            <div className="space-y-2">
              <label htmlFor="slack-channel" className="text-sm font-medium">
                {t('notificationChannelForm.channelOptional')}
              </label>
              <input
                id="slack-channel"
                placeholder={t('notificationChannelForm.alerts')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('slackChannel')}
              />
              <p className="text-xs text-muted-foreground">
                {t('notificationChannelForm.overrideTheDefaultChannelConfiguredInThe')}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Teams Configuration */}
      {watchType === 'teams' && (
        <div className="rounded-md border bg-muted/20 p-4">
          <h3 className="text-sm font-semibold mb-4">{t('notificationChannelForm.microsoftTeamsConfiguration')}</h3>
          <div className="space-y-2">
            <label htmlFor="teams-webhook" className="text-sm font-medium">
              {t('notificationChannelForm.webhookUrl')}
            </label>
            <input
              id="teams-webhook"
              placeholder={t('notificationChannelForm.httpsOutlookOfficeComWebhook')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('teamsWebhookUrl')}
              {...invalid('teams-webhook', errors.teamsWebhookUrl)}
            />
            <FieldFault id="teams-webhook" error={errors.teamsWebhookUrl} />
            <p className="text-xs text-muted-foreground">
              {t('notificationChannelForm.createAnIncomingWebhookConnectorInYour')}
            </p>
          </div>
        </div>
      )}

      {/* PagerDuty Configuration */}
      {watchType === 'pagerduty' && (
        <div className="rounded-md border bg-muted/20 p-4">
          <h3 className="text-sm font-semibold mb-4">{t('notificationChannelForm.pagerdutyConfiguration')}</h3>
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="pagerduty-key" className="text-sm font-medium">
                {t('notificationChannelForm.integrationKey')}
              </label>
              <input
                id="pagerduty-key"
                type="password"
                placeholder={t('notificationChannelForm.enterYourPagerdutyIntegrationKey')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('pagerdutyIntegrationKey')}
                {...invalid('pagerduty-key', errors.pagerdutyIntegrationKey)}
              />
              <FieldFault id="pagerduty-key" error={errors.pagerdutyIntegrationKey} />
              <p className="text-xs text-muted-foreground">
                {t('notificationChannelForm.findThisInYourPagerdutyServiceS')}
              </p>
            </div>
            <div className="space-y-2">
              <label htmlFor="pagerduty-severity" className="text-sm font-medium">
                {t('notificationChannelForm.defaultSeverity')}
              </label>
              <select
                id="pagerduty-severity"
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('pagerdutySeverity')}
              >
                <option value="critical">{t('notificationChannelForm.critical')}</option>
                <option value="error">{t('notificationChannelForm.error')}</option>
                <option value="warning">{t('notificationChannelForm.warning')}</option>
                <option value="info">{t('notificationChannelForm.info')}</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {/* Pushover Configuration */}
      {watchType === 'pushover' && (
        <div className="rounded-md border bg-muted/20 p-4">
          <h3 className="text-sm font-semibold mb-4">{t('notificationChannelForm.pushoverConfiguration')}</h3>
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <label htmlFor="pushover-token" className="text-sm font-medium">
                  {t('notificationChannelForm.applicationToken')}
                </label>
                <input
                  id="pushover-token"
                  type="password"
                  placeholder={t('notificationChannelForm.leaveBlankToInheritFromPartner')}
                  maxLength={30}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('pushoverToken')}
                  {...invalid('pushover-token', errors.pushoverToken)}
                />
                <FieldFault id="pushover-token" error={errors.pushoverToken} />
                {!errors.pushoverToken && (
                  <p className="text-xs text-muted-foreground">
                    {t('notificationChannelForm.value30CharAppKeyFromYourPushover')}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <label htmlFor="pushover-user" className="text-sm font-medium">
                  {t('notificationChannelForm.userOrGroupKey')}
                </label>
                <input
                  id="pushover-user"
                  type="text"
                  placeholder={t('notificationChannelForm.leaveBlankToInheritFromPartner')}
                  maxLength={30}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('pushoverUser')}
                  {...invalid('pushover-user', errors.pushoverUser)}
                />
                <FieldFault id="pushover-user" error={errors.pushoverUser} />
                {!errors.pushoverUser && (
                  <p className="text-xs text-muted-foreground">
                    {t('notificationChannelForm.value30CharUserGroupKeyBlankUses')}
                  </p>
                )}
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-2">
                <label htmlFor="pushover-device" className="text-sm font-medium">
                  {t('notificationChannelForm.deviceOptional')}
                </label>
                <input
                  id="pushover-device"
                  type="text"
                  placeholder={t('notificationChannelForm.iphoneBdunn')}
                  maxLength={25}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('pushoverDevice')}
                  {...invalid('pushover-device', errors.pushoverDevice)}
                />
                <FieldFault id="pushover-device" error={errors.pushoverDevice} />
              </div>
              <div className="space-y-2">
                <label htmlFor="pushover-priority" className="text-sm font-medium">
                  {t('notificationChannelForm.priority')}
                </label>
                <select
                  id="pushover-priority"
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('pushoverPriority', { valueAsNumber: true })}
                >
                  <option value={-2}>{t('notificationChannelForm.lowestNoNotificationUi')}</option>
                  <option value={-1}>{t('notificationChannelForm.lowSilent')}</option>
                  <option value={0}>{t('notificationChannelForm.normal')}</option>
                  <option value={1}>{t('notificationChannelForm.highBypassQuietHours')}</option>
                  <option value={2}>{t('notificationChannelForm.emergencyRepeatsUntilAck')}</option>
                </select>
                <p className="text-xs text-muted-foreground">
                  {t('notificationChannelForm.fallsBackToAlertSeverityMappingWhen')}
                </p>
              </div>
              <div className="space-y-2">
                <label htmlFor="pushover-sound" className="text-sm font-medium">
                  {t('notificationChannelForm.soundOptional')}
                </label>
                <input
                  id="pushover-sound"
                  type="text"
                  placeholder={t('notificationChannelForm.pushover')}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('pushoverSound')}
                />
                <p className="text-xs text-muted-foreground">
                  {t('notificationChannelForm.builtInNamePushoverBikeBugleOr')}
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Webhook Configuration */}
      {watchType === 'webhook' && (
        <div className="rounded-md border bg-muted/20 p-4">
          <h3 className="text-sm font-semibold mb-4">{t('notificationChannelForm.webhookConfiguration')}</h3>
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-2 sm:col-span-2">
                <label htmlFor="webhook-url" className="text-sm font-medium">
                  {t('notificationChannelForm.url')}
                </label>
                <input
                  id="webhook-url"
                  placeholder={t('notificationChannelForm.httpsApiExampleComAlerts')}
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('webhookUrl')}
                  {...invalid('webhook-url', errors.webhookUrl)}
                />
                <FieldFault id="webhook-url" error={errors.webhookUrl} />
              </div>
              <div className="space-y-2">
                <label htmlFor="webhook-method" className="text-sm font-medium">
                  {t('notificationChannelForm.method')}
                </label>
                <select
                  id="webhook-method"
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('webhookMethod')}
                >
                  <option value="POST">{t('notificationChannelForm.post')}</option>
                  <option value="PUT">{t('notificationChannelForm.put')}</option>
                  <option value="PATCH">{t('notificationChannelForm.patch')}</option>
                </select>
              </div>
            </div>

            {/* Headers */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium">{t('notificationChannelForm.headers')}</label>
                <button
                  ref={addRowRef}
                  type="button"
                  onClick={() => appendHeader({ key: '', value: '' })}
                  className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                >
                  <Plus className="h-3 w-3" />
                  {t('notificationChannelForm.addHeader')}
                </button>
              </div>
              {headerFields.length > 0 ? (
                <div className="space-y-2">
                  {headerFields.map((field, index) => (
                    <div key={field.id} className="flex items-center gap-2">
                      <input
                        placeholder={t('notificationChannelForm.headerKey')}
                        className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        aria-label={t('notificationChannelForm.headerKeyNumber', { number: index + 1 })}
                        {...register(`webhookHeaders.${index}.key`)}
                      />
                      <input
                        placeholder={t('notificationChannelForm.headerValue')}
                        className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        aria-label={t('notificationChannelForm.headerValueNumber', { number: index + 1 })}
                        {...register(`webhookHeaders.${index}.value`)}
                      />
                      <button
                        type="button"
                        onClick={(event) => removeRow(event, () => removeHeader(index))}
                        aria-label={t('notificationChannelForm.removeNamed', { name: headerKeys[index]?.trim() || t('notificationChannelForm.headerNumber', { number: index + 1 }) })}
                        className="flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">{t('notificationChannelForm.noCustomHeadersConfigured')}</p>
              )}
            </div>

            {/* Authentication */}
            <div className="space-y-2">
              <label htmlFor="webhook-auth-type" className="text-sm font-medium">{t('notificationChannelForm.authentication')}</label>
              <select
                id="webhook-auth-type"
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('webhookAuthType')}
              >
                <option value="none">{t('notificationChannelForm.noAuthentication')}</option>
                <option value="basic">{t('notificationChannelForm.basicAuth')}</option>
                <option value="bearer">{t('notificationChannelForm.bearerToken')}</option>
                {/* Set through the API: the form keeps it and has no fields for it. */}
                {defaultValues?.webhookAuthType === 'api_key' && <option value="api_key">{t('notificationChannelForm.apiKey')}</option>}
              </select>
            </div>

            {watchAuthType === 'basic' && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <label htmlFor="webhook-username" className="text-sm font-medium">
                    {t('notificationChannelForm.username')}
                  </label>
                  <input
                    id="webhook-username"
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register('webhookAuthUsername')}
                    {...invalid('webhook-username', errors.webhookAuthUsername)}
                  />
                  <FieldFault id="webhook-username" error={errors.webhookAuthUsername} />
                </div>
                <div className="space-y-2">
                  <label htmlFor="webhook-password" className="text-sm font-medium">
                    {t('notificationChannelForm.password')}
                  </label>
                  <input
                    id="webhook-password"
                    type="password"
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register('webhookAuthPassword')}
                    {...invalid('webhook-password', errors.webhookAuthPassword)}
                  />
                  <FieldFault id="webhook-password" error={errors.webhookAuthPassword} />
                </div>
              </div>
            )}

            {watchAuthType === 'bearer' && (
              <div className="space-y-2">
                <label htmlFor="webhook-token" className="text-sm font-medium">
                  {t('notificationChannelForm.bearerToken')}
                </label>
                <input
                  id="webhook-token"
                  type="password"
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  {...register('webhookAuthToken')}
                  {...invalid('webhook-token', errors.webhookAuthToken)}
                />
                <FieldFault id="webhook-token" error={errors.webhookAuthToken} />
              </div>
            )}
          </div>
        </div>
      )}

      {/* SMS Configuration */}
      {watchType === 'sms' && (
        <div className="rounded-md border bg-muted/20 p-4">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold">{t('notificationChannelForm.smsConfiguration')}</h3>
            <button
              ref={addRowRef}
              type="button"
              onClick={() => appendSms({ value: '' })}
              className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            >
              <Plus className="h-4 w-4" />
              {t('notificationChannelForm.addNumber')}
            </button>
          </div>
          <div className="space-y-3">
            {smsFields.map((field, index) => (
              <div key={field.id} className="flex items-center gap-2">
                <input
                  placeholder="+1234567890"
                  className="h-10 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  aria-label={t('notificationChannelForm.phoneNumber', { number: index + 1 })}
                  {...register(`smsPhoneNumbers.${index}.value`)}
                  {...(wrongPhones[index] ? invalid('sms-phone-numbers', phoneFault) : {})}
                />
                {smsFields.length > 1 && (
                  <button
                    type="button"
                    onClick={(event) => removeRow(event, () => removeSms(index))}
                    aria-label={t('notificationChannelForm.removeNamed', { name: phones[index]?.trim() || t('notificationChannelForm.phoneNumber', { number: index + 1 }) })}
                    className="flex h-10 w-10 items-center justify-center rounded-md hover:bg-muted text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {t('notificationChannelForm.enterPhoneNumbersInInternationalFormatE')}
          </p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="sms-from" className="text-sm font-medium">
                {t('notificationChannelForm.twilioFromNumberOptional')}
              </label>
              <input
                id="sms-from"
                placeholder="+1234567890"
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('smsFrom')}
                {...invalid('sms-from', errors.smsFrom)}
              />
              <p className="text-xs text-muted-foreground">
                {t('notificationChannelForm.optionalOverrideForSenderNumberWhenNot')}
              </p>
              <FieldFault id="sms-from" error={errors.smsFrom} />
            </div>
            <div className="space-y-2">
              <label htmlFor="sms-messaging-service" className="text-sm font-medium">
                {t('notificationChannelForm.twilioMessagingServiceSidOptional')}
              </label>
              <input
                id="sms-messaging-service"
                placeholder={t('notificationChannelForm.mgxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('smsMessagingServiceSid')}
              />
              <p className="text-xs text-muted-foreground">
                {t('notificationChannelForm.optionalOverrideForTwilioMessagingServicePer')}
              </p>
            </div>
          </div>
          <div className="mt-2"><FieldFault id="sms-phone-numbers" error={phoneFault} /></div>
        </div>
      )}

      {/* Per-Channel Message Templates */}
      <div className="rounded-md border bg-muted/20 p-4">
        <h3 className="text-sm font-semibold mb-1">{t('notificationChannelForm.customMessageTemplates')}</h3>
        <p className="text-xs text-muted-foreground mb-4">
          {t('notificationChannelForm.overrideDefaultNotificationMessagesUse')} {'{{variable}}'} {t('notificationChannelForm.syntaxForDynamicValues')}
          {' '}{'{{alertName}}'}, {'{{deviceName}}'}, {'{{severity}}'}, {'{{message}}'}, {'{{orgName}}'}, {'{{triggeredAt}}'}{t('notificationChannelForm.leaveBlankToUseDefaults')}
        </p>
        <div className="space-y-4">
          <div className="space-y-2">
            <label htmlFor="template-triggered" className="text-sm font-medium">
              {t('notificationChannelForm.alertTriggeredTemplate')}
            </label>
            <textarea
              id="template-triggered"
              rows={3}
              placeholder={t('notificationChannelForm.alertValueValueIsValueThresholdValue')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('templateTriggered')}
            />
          </div>
          <div className="space-y-2">
            <label htmlFor="template-resolved" className="text-sm font-medium">
              {t('notificationChannelForm.alertResolvedTemplate')}
            </label>
            <textarea
              id="template-resolved"
              rows={3}
              placeholder={t('notificationChannelForm.resolvedValueValueHasReturnedToNormal')}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('templateResolved')}
            />
          </div>
        </div>
      </div>

      </PermissionFieldset>
      </div>
      {/* Form Actions */}
      <div className="flex justify-end gap-2 border-t px-5 py-4">
        <button
          type="button"
          onClick={onCancel}
          className="h-9 rounded-md border px-4 text-sm font-medium text-foreground transition hover:bg-muted"
        >
          {readOnly ? t('common:actions.close') : t('notificationChannelForm.cancel')}
        </button>
        {!readOnly && <button
          type="submit"
          // Not `disabled`, which would drop the focus; the handler takes no second press.
          aria-disabled={isLoading || undefined}
          className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
        >
          {isLoading ? t('common:states.saving') : (submitLabel ?? t('notificationChannelForm.saveChannel'))}
        </button>}
      </div>
    </form>
  );
}
