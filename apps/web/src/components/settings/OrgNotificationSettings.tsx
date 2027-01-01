import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Bell, Mail, MessageSquare, Plus, Save, Trash2, Webhook } from 'lucide-react';
import { isMaskedListEntry } from '@/lib/redactedSecret';
import NotificationSettingsUnusedNote from './NotificationSettingsUnusedNote';
import SavedSecretInput from './SavedSecretInput';
import { useSettingsDraft, type SettingsPatch } from './useSettingsDraft';
import { useReportDirty } from './useReportDirty';

type NotificationsBase = {
  fromAddress?: string;
  replyTo?: string;
  useCustomSmtp?: boolean;
  smtpHost?: string;
  /** The organization editor stores text; the partner's value is a number. */
  smtpPort?: string | number;
  smtpUsername?: string;
  smtpEncryption?: string;
  slackWebhookUrl?: string;
  slackChannel?: string;
  preferences?: Record<string, Record<string, boolean>>;
};
type NotificationsData = NotificationsBase & { webhooks?: string[] };

/**
 * Webhooks are saved as what was added and removed here, never as a whole
 * list: another person may have added one since this page was loaded (#15074).
 */
type WebhookEdits = { add?: string[]; remove?: string[] };
type NotificationsForm = NotificationsBase & { webhooks?: WebhookEdits };

type OrgNotificationSettingsProps = {
  notifications?: NotificationsData;
  onDirty?: (dirty?: boolean) => void;
  /** Saves the edited fields; `false` when they were not stored. */
  onSave?: (changes: SettingsPatch<NotificationsForm>) => Promise<boolean> | boolean | void;
  locked?: string[];
  /** The merged settings: for a locked field, the partner's value. */
  effective?: NotificationsData;
};

const slackChannels = ['#ops-alerts', '#security', '#it-helpdesk'];

const alertTypes = [
  { id: 'critical', labelKey: 'orgNotificationSettings.preferences.alertTypes.critical' },
  { id: 'policy', labelKey: 'orgNotificationSettings.preferences.alertTypes.policy' },
  { id: 'device', labelKey: 'orgNotificationSettings.preferences.alertTypes.device' },
  { id: 'updates', labelKey: 'orgNotificationSettings.preferences.alertTypes.updates' },
  { id: 'billing', labelKey: 'orgNotificationSettings.preferences.alertTypes.billing' },
];

const channelOptions = [
  { id: 'email', labelKey: 'orgNotificationSettings.preferences.channels.email' },
  { id: 'slack', labelKey: 'orgNotificationSettings.preferences.channels.slack' },
  { id: 'webhook', labelKey: 'orgNotificationSettings.preferences.channels.webhook' },
];

// Nothing applies where nothing is stored, so a setting nobody chose stays empty.
const NO_DEFAULTS: NotificationsForm = {};

export default function OrgNotificationSettings({
  notifications,
  onDirty,
  onSave,
  locked,
  effective
}: OrgNotificationSettingsProps) {
  const { t } = useTranslation('settings');
  const isLocked = (field: string) => locked?.includes(`notifications.${field}`) ?? false;
  const { webhooks: savedWebhooks = [], ...stored } = notifications ?? {};
  const form = useSettingsDraft<NotificationsForm>(stored, NO_DEFAULTS, onDirty);
  // A locked field shows the partner's value, which is the one that applies.
  const value = <K extends keyof NotificationsBase>(field: K): NotificationsBase[K] =>
    isLocked(field) ? effective?.[field] : form.shown[field];
  const slackWebhookUrl = value('slackWebhookUrl');
  const slackChannel = value('slackChannel') ?? '';
  const addedWebhooks = form.shown.webhooks?.add ?? [];
  const removedWebhooks = form.shown.webhooks?.remove ?? [];
  const webhooks = isLocked('webhooks')
    ? effective?.webhooks ?? []
    : [...savedWebhooks.filter((entry) => !removedWebhooks.includes(entry)), ...addedWebhooks];
  const preferences = value('preferences') ?? {};
  // A stored channel may be any text (the partner types it), so keep it selectable.
  const channelChoices = slackChannel && !slackChannels.includes(slackChannel) ? [slackChannel, ...slackChannels] : slackChannels;
  const [newWebhook, setNewWebhook] = useState('');
  // The list waits for a running save: an entry that is being stored must not be sent again.
  const [saving, setSaving] = useState(false);
  const webhooksFixed = isLocked('webhooks') || saving;
  useReportDirty(form.hasEdits || newWebhook.trim() !== '', onDirty);

  const handleAddWebhook = () => {
    if (!newWebhook.trim()) {
      return;
    }
    form.edit({ webhooks: { add: [...addedWebhooks, newWebhook.trim()] } });
    setNewWebhook('');
  };

  // Saved webhook URLs come back only as keyed markers; a marker names the
  // entry to remove. One that was only added here is dropped again.
  const handleRemoveWebhook = (index: number) => {
    const firstAdded = webhooks.length - addedWebhooks.length;
    form.edit({ webhooks: index < firstAdded
      ? { remove: [...removedWebhooks, webhooks[index]!] }
      : { add: addedWebhooks.filter((_, i) => i !== index - firstAdded) } });
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await form.save((changes) =>
        // The partner can lock a field after it was edited here; its value applies then.
        onSave?.(Object.fromEntries(Object.entries(changes).filter(([field]) => !isLocked(field)))));
    } finally {
      setSaving(false);
    }
  };

  const smtpFields = [
    { label: t('orgNotificationSettings.email.smtpHost'), field: 'smtpHost' },
    { label: t('orgNotificationSettings.email.port'), field: 'smtpPort' },
    { label: t('orgNotificationSettings.email.username'), field: 'smtpUsername' }
  ] as const;

  return (
    <section className="space-y-6 rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">{t('orgNotificationSettings.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('orgNotificationSettings.description')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={!form.hasEdits}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {t('orgNotificationSettings.save')}
        </button>
      </div>

      <NotificationSettingsUnusedNote testId="org-notifications-unused" level="organization" />

      <div className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-6">
          <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Mail className="h-4 w-4" />
              {t('orgNotificationSettings.email.title')}
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <label className="text-sm font-medium">{t('orgNotificationSettings.email.fromAddress')}</label>
                <input
                  type="email"
                  value={value('fromAddress') ?? ''}
                  disabled={isLocked('fromAddress')}
                  onChange={event => {
                    form.edit({ fromAddress: event.target.value });
                  }}
                  className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('fromAddress') ? 'opacity-60' : ''}`}
                />
                {isLocked('fromAddress') && (
                  <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
                )}
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">{t('orgNotificationSettings.email.replyTo')}</label>
                <input
                  type="email"
                  value={value('replyTo') ?? ''}
                  disabled={isLocked('replyTo')}
                  onChange={event => {
                    form.edit({ replyTo: event.target.value });
                  }}
                  className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('replyTo') ? 'opacity-60' : ''}`}
                />
                {isLocked('replyTo') && (
                  <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
                )}
              </div>
            </div>

            <label className={`flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2 text-sm ${isLocked('useCustomSmtp') ? 'opacity-60' : ''}`}>
              <span>{t('orgNotificationSettings.email.useCustomSmtp')}</span>
              <input
                type="checkbox"
                checked={value('useCustomSmtp') ?? false}
                disabled={isLocked('useCustomSmtp')}
                onChange={event => {
                  form.edit({ useCustomSmtp: event.target.checked });
                }}
                className="h-4 w-4"
              />
            </label>
            {isLocked('useCustomSmtp') && (
              <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
            )}

            {value('useCustomSmtp') ? (
              <div className="grid gap-4 md:grid-cols-2">
                {smtpFields.map(field => (
                  <div key={field.label} className="space-y-2">
                    <label className="text-sm font-medium">{field.label}</label>
                    <input
                      type="text"
                      value={value(field.field) ?? ''}
                      disabled={isLocked(field.field)}
                      onChange={event => {
                        form.edit({ [field.field]: event.target.value });
                      }}
                      className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked(field.field) ? 'opacity-60' : ''}`}
                    />
                    {isLocked(field.field) && (
                      <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
                    )}
                  </div>
                ))}
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t('orgNotificationSettings.email.encryption')}</label>
                  <select
                    value={value('smtpEncryption') ?? ''}
                    disabled={isLocked('smtpEncryption')}
                    onChange={event => {
                      form.edit({ smtpEncryption: event.target.value });
                    }}
                    className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('smtpEncryption') ? 'opacity-60' : ''}`}
                  >
                    <option value="">{t('orgNotificationSettings.notSet')}</option>
                    <option value="tls">{t('orgNotificationSettings.email.tls')}</option>
                    <option value="ssl">{t('orgNotificationSettings.email.ssl')}</option>
                    <option value="none">{t('common:labels.none')}</option>
                  </select>
                  {isLocked('smtpEncryption') && (
                    <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
                  )}
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t('orgNotificationSettings.email.managedSmtp')}
              </p>
            )}
          </div>

          <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              <MessageSquare className="h-4 w-4" />
              {t('orgNotificationSettings.slack.title')}
            </div>
            <SavedSecretInput
              // Remount when the stored value changes (e.g. removed by a save)
              // so the field's "saved" state follows it.
              key={(isLocked('slackWebhookUrl') ? effective : notifications)?.slackWebhookUrl ? 'saved' : 'unset'}
              value={slackWebhookUrl}
              saved={Boolean((isLocked('slackWebhookUrl') ? effective : notifications)?.slackWebhookUrl)}
              onChange={next => {
                // `undefined`: the field was emptied again, with nothing stored to keep.
                form.edit({ slackWebhookUrl: next ?? '' });
              }}
              label={t('orgNotificationSettings.slack.webhookUrl')}
              testId="org-notifications-slack-webhook"
              disabled={isLocked('slackWebhookUrl')}
            >
              {isLocked('slackWebhookUrl') && (
                <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
              )}
            </SavedSecretInput>
            <div>
              <div className="space-y-2">
                <label className="text-sm font-medium">{t('orgNotificationSettings.slack.defaultChannel')}</label>
                <select
                  value={slackChannel}
                  disabled={isLocked('slackChannel')}
                  onChange={event => {
                    form.edit({ slackChannel: event.target.value });
                  }}
                  className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked('slackChannel') ? 'opacity-60' : ''}`}
                >
                  <option value="">{t('orgNotificationSettings.notSet')}</option>
                  {channelChoices.map(channel => (
                    <option key={channel} value={channel}>
                      {channel}
                    </option>
                  ))}
                </select>
                {isLocked('slackChannel') && (
                  <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
                )}
              </div>
            </div>
          </div>

          <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Webhook className="h-4 w-4" />
              {t('orgNotificationSettings.webhooks.title')}
            </div>
            {isLocked('webhooks') && (
              <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
            )}
            <div className={`flex flex-wrap gap-2 ${isLocked('webhooks') ? 'opacity-60' : ''}`}>
              <input
                type="text"
                data-testid="org-notifications-webhook-new"
                value={newWebhook}
                disabled={isLocked('webhooks')}
                onChange={event => setNewWebhook(event.target.value)}
                placeholder={t('orgNotificationSettings.webhooks.placeholder')}
                className="h-10 flex-1 rounded-md border bg-background px-3 text-sm"
              />
              <button
                type="button"
                data-testid="org-notifications-webhook-add"
                onClick={handleAddWebhook}
                disabled={webhooksFixed}
                className="inline-flex h-10 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted disabled:opacity-50"
              >
                <Plus className="h-4 w-4" />
                {t('common:actions.add')}
              </button>
            </div>
            <div className="space-y-2">
              {webhooks.map((url, index) => (
                <div
                  key={`${index}:${url}`}
                  data-testid={isMaskedListEntry(url) ? 'org-notifications-webhook-saved' : 'org-notifications-webhook-pending'}
                  className="flex items-center justify-between rounded-md border bg-background px-3 py-2 text-xs"
                >
                  <span className={`truncate ${isMaskedListEntry(url) ? 'text-muted-foreground' : ''}`}>
                    {isMaskedListEntry(url) ? t('orgNotificationSettings.webhooks.savedEntry') : url}
                  </span>
                  <button
                    type="button"
                    data-testid="org-notifications-webhook-remove"
                    onClick={() => handleRemoveWebhook(index)}
                    disabled={webhooksFixed}
                    className="inline-flex items-center gap-1 text-muted-foreground transition hover:text-foreground disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t('common:actions.remove')}
                  </button>
                </div>
              ))}
              {webhooks.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('orgNotificationSettings.webhooks.empty')}</p>
              ) : null}
            </div>
          </div>
        </div>

        <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Bell className="h-4 w-4" />
            {t('orgNotificationSettings.preferences.title')}
          </div>
          <div className="overflow-auto">
            <table className="w-full min-w-[340px] text-left text-xs">
              <thead className="bg-muted/40 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-2 py-2">{t('orgNotificationSettings.preferences.alertType')}</th>
                  {channelOptions.map(channel => (
                    <th key={channel.id} className="px-2 py-2">
                      {t(/* i18n-dynamic */ channel.labelKey)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {alertTypes.map(alert => (
                  <tr key={alert.id} className="border-t">
                    <td className="px-2 py-2 text-sm font-medium">{t(/* i18n-dynamic */ alert.labelKey)}</td>
                    {channelOptions.map(channel => (
                      <td key={channel.id} className={`px-2 py-2 ${isLocked('preferences') ? 'opacity-60' : ''}`}>
                        <input
                          type="checkbox"
                          checked={preferences[alert.id]?.[channel.id] ?? false}
                          data-testid={`org-notifications-preference-${alert.id}-${channel.id}`}
                          disabled={isLocked('preferences')}
                          onChange={event => {
                            form.edit({ preferences: { [alert.id]: { [channel.id]: event.target.checked } } });
                          }}
                          className="h-4 w-4"
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('orgNotificationSettings.preferences.description')}
          </p>
          {isLocked('preferences') && (
            <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
          )}
        </div>
      </div>
    </section>
  );
}
