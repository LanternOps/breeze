import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Bell, Mail, MessageSquare, Plus, Save, Trash2, Webhook } from 'lucide-react';
import { isMaskedListEntry } from '@/lib/redactedSecret';
import NotificationSettingsUnusedNote from './NotificationSettingsUnusedNote';
import SavedSecretInput from './SavedSecretInput';

type NotificationsData = {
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
  webhooks?: string[];
  preferences?: Record<string, Record<string, boolean>>;
};

type OrgNotificationSettingsProps = {
  notifications?: NotificationsData;
  onDirty?: () => void;
  onSave?: (data: NotificationsData) => void;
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

export default function OrgNotificationSettings({
  notifications,
  onDirty,
  onSave,
  locked,
  effective
}: OrgNotificationSettingsProps) {
  const { t } = useTranslation('settings');
  const isLocked = (field: string) => locked?.includes(`notifications.${field}`) ?? false;
  // Only what the person changed. Everything else is drawn from what is stored,
  // so a setting nobody chose stays empty and is not written by a save.
  const [draft, setDraft] = useState<NotificationsData>({});
  const [newWebhook, setNewWebhook] = useState('');

  // After a save the page re-reads the org: start over from what is stored, so
  // values typed here show as saved and a second save sends the new markers.
  useEffect(() => {
    setDraft({});
  }, [notifications]);

  const stored = <K extends keyof NotificationsData>(field: K): NotificationsData[K] =>
    isLocked(field) ? effective?.[field] : field in draft ? draft[field] : notifications?.[field];
  const change = (patch: NotificationsData) => {
    setDraft(prev => ({ ...prev, ...patch }));
    onDirty?.();
  };

  const fromAddress = stored('fromAddress') ?? '';
  const replyTo = stored('replyTo') ?? '';
  const useCustomSmtp = stored('useCustomSmtp') ?? false;
  const smtpEncryption = stored('smtpEncryption') ?? '';
  const slackWebhookUrl = stored('slackWebhookUrl') || '';
  const slackChannel = stored('slackChannel') ?? '';
  const webhooks = stored('webhooks') ?? [];
  const preferences = stored('preferences') ?? {};
  // A stored channel may be any text (the partner types it), so keep it selectable.
  const channelChoices = slackChannel && !slackChannels.includes(slackChannel) ? [slackChannel, ...slackChannels] : slackChannels;

  const handleAddWebhook = () => {
    if (!newWebhook.trim()) {
      return;
    }
    change({ webhooks: [...webhooks, newWebhook.trim()] });
    setNewWebhook('');
  };

  // Saved webhook URLs come back only as keyed markers. Sending a marker back
  // keeps that saved entry and leaving it out removes it, so removal is just
  // dropping the entry from the list.
  const handleRemoveWebhook = (index: number) => {
    change({ webhooks: webhooks.filter((_, i) => i !== index) });
  };

  const handleSave = () => {
    const data: NotificationsData = { ...notifications };
    for (const field of Object.keys(draft) as Array<keyof NotificationsData>) {
      // The partner's value applies there: what the organization has stored goes back unchanged.
      if (!isLocked(field)) Object.assign(data, { [field]: draft[field] });
    }
    // A partner-managed secret is left out: the API keeps whatever the org has stored.
    if (isLocked('slackWebhookUrl')) delete data.slackWebhookUrl;
    if (isLocked('webhooks')) delete data.webhooks;
    onSave?.(data);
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
          onClick={handleSave}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90"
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
                  value={fromAddress}
                  disabled={isLocked('fromAddress')}
                  onChange={event => change({ fromAddress: event.target.value })}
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
                  value={replyTo}
                  disabled={isLocked('replyTo')}
                  onChange={event => change({ replyTo: event.target.value })}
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
                checked={useCustomSmtp}
                disabled={isLocked('useCustomSmtp')}
                onChange={event => change({ useCustomSmtp: event.target.checked })}
                className="h-4 w-4"
              />
            </label>
            {isLocked('useCustomSmtp') && (
              <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
            )}

            {useCustomSmtp ? (
              <div className="grid gap-4 md:grid-cols-2">
                {smtpFields.map(field => (
                  <div key={field.label} className="space-y-2">
                    <label className="text-sm font-medium">{field.label}</label>
                    <input
                      type="text"
                      value={stored(field.field) ?? ''}
                      disabled={isLocked(field.field)}
                      onChange={event => change({ [field.field]: event.target.value })}
                      className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${isLocked(field.field) ? 'opacity-60' : ''}`}
                    />
                    {isLocked(field.field) && (
                      <span className="text-xs text-amber-600 dark:text-amber-400 italic">{t('orgNotificationSettings.managedByPartner')}</span>
                    )}
                  </div>
                ))}
                <div className="space-y-2">
                  <label htmlFor="org-notifications-smtp-password" className="text-sm font-medium">{t('orgNotificationSettings.email.password')}</label>
                  <input
                    id="org-notifications-smtp-password"
                    type="password"
                    disabled
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm opacity-60"
                  />
                  <p className="text-xs text-muted-foreground">{t('orgNotificationSettings.email.passwordNotStored')}</p>
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t('orgNotificationSettings.email.encryption')}</label>
                  <select
                    value={smtpEncryption}
                    disabled={isLocked('smtpEncryption')}
                    onChange={event => change({ smtpEncryption: event.target.value })}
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
              onChange={next => change({ slackWebhookUrl: next })}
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
                  onChange={event => change({ slackChannel: event.target.value })}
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
                disabled={isLocked('webhooks')}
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
                    disabled={isLocked('webhooks')}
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
                          onChange={event =>
                            change({
                              preferences: {
                                ...preferences,
                                [alert.id]: { ...preferences[alert.id], [channel.id]: event.target.checked }
                              }
                            })
                          }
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
