import type { InheritableNotificationSettings } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import NotificationSettingsUnusedNote from './NotificationSettingsUnusedNote';
import SavedSecretInput from './SavedSecretInput';
import FieldLabel from './partnerSettings/FieldLabel';
import SettingBadge from './partnerSettings/SettingBadge';
import InheritanceLine from './partnerSettings/InheritanceLine';
import OrgChoiceSelect from './partnerSettings/OrgChoiceSelect';
import { useFormLocked } from './partnerSettings/formLock';

type Props = {
  data: InheritableNotificationSettings;
  onChange: (data: InheritableNotificationSettings) => void;
};

export default function PartnerNotificationsTab({ data, onChange }: Props) {
  const { t } = useTranslation('settings');
  const locked = useFormLocked();
  const set = (patch: Partial<InheritableNotificationSettings>) =>
    onChange({ ...data, ...patch });

  return (
    <div className="space-y-6">
      <NotificationSettingsUnusedNote testId="partner-notifications-unused" level="partner" />
      <div className="grid gap-6 sm:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="partner-notifications-from-address" className="text-sm font-medium">{t('partnerNotifications.fromAddress')}</label>
          <input
            disabled={locked}
            id="partner-notifications-from-address"
            type="email"
            value={data.fromAddress ?? ''}
            onChange={e => set({ fromAddress: e.target.value || undefined })}
            placeholder={t('partnerNotifications.notSet')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm"
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="partner-notifications-reply-to" className="text-sm font-medium">{t('partnerNotifications.replyTo')}</label>
          <input
            disabled={locked}
            id="partner-notifications-reply-to"
            type="email"
            value={data.replyTo ?? ''}
            onChange={e => set({ replyTo: e.target.value || undefined })}
            placeholder={t('partnerNotifications.notSet')}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm"
          />
        </div>
      </div>

      {/* Custom SMTP */}
      <div className="space-y-4 border-t pt-6">
        <div className="space-y-2">
          <label htmlFor="partner-notifications-use-custom-smtp" className="block text-sm font-medium">{t('partnerNotifications.useCustomSmtp')}</label>
          <OrgChoiceSelect
            disabled={locked}
            id="partner-notifications-use-custom-smtp"
            value={data.useCustomSmtp}
            onChange={useCustomSmtp => set({ useCustomSmtp })}
            className="sm:max-w-xs"
          />
        </div>

        {data.useCustomSmtp && (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="partner-notifications-smtp-host" className="text-sm font-medium">{t('partnerNotifications.smtpHost')}</label>
              <input
                disabled={locked}
                id="partner-notifications-smtp-host"
                type="text"
                value={data.smtpHost ?? ''}
                onChange={e => set({ smtpHost: e.target.value || undefined })}
                placeholder={t('partnerNotifications.smtpHostPlaceholder')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="partner-notifications-smtp-port" className="text-sm font-medium">{t('partnerNotifications.smtpPort')}</label>
              <input
                disabled={locked}
                id="partner-notifications-smtp-port"
                type="number"
                value={data.smtpPort ?? ''}
                onChange={e => set({ smtpPort: e.target.value ? Number(e.target.value) : undefined })}
                placeholder={t('partnerNotifications.smtpPortPlaceholder')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="partner-notifications-smtp-username" className="text-sm font-medium">{t('partnerNotifications.smtpUsername')}</label>
              <input
                disabled={locked}
                id="partner-notifications-smtp-username"
                type="text"
                value={data.smtpUsername ?? ''}
                onChange={e => set({ smtpUsername: e.target.value || undefined })}
                placeholder={t('partnerNotifications.notSet')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="partner-notifications-smtp-encryption" className="text-sm font-medium">{t('partnerNotifications.encryption')}</label>
              <select
                disabled={locked}
                id="partner-notifications-smtp-encryption"
                value={data.smtpEncryption ?? ''}
                onChange={e => set({ smtpEncryption: (e.target.value || undefined) as InheritableNotificationSettings['smtpEncryption'] })}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              >
                <option value="">{t('partnerNotifications.notSet')}</option>
                <option value="tls">TLS</option>
                <option value="ssl">SSL</option>
                <option value="none">{t('common:labels.none')}</option>
              </select>
            </div>
          </div>
        )}
      </div>

      {/* Slack */}
      <div className="space-y-4 border-t pt-6">
        <h3 className="text-sm font-semibold">{t('partnerNotifications.slackIntegration')}</h3>
        <div className="grid gap-4 sm:grid-cols-2">
          <SavedSecretInput
            disabled={locked}
            value={data.slackWebhookUrl}
            onChange={slackWebhookUrl => set({ slackWebhookUrl })}
            label={t('partnerNotifications.slackWebhook')}
            testId="partner-notifications-slack-webhook"
            notSetPlaceholder={t('partnerNotifications.notSet')}
          />
          <div className="space-y-2">
            <label htmlFor="partner-notifications-slack-channel" className="text-sm font-medium">{t('partnerNotifications.slackChannel')}</label>
            <input
              disabled={locked}
              id="partner-notifications-slack-channel"
              type="text"
              value={data.slackChannel ?? ''}
              onChange={e => set({ slackChannel: e.target.value || undefined })}
              placeholder={t('partnerNotifications.slackChannelPlaceholder')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
          </div>
        </div>
      </div>

      {/* Pushover defaults */}
      <div className="space-y-4 border-t pt-6">
        <div>
          <h3 className="text-sm font-semibold">{t('partnerNotifications.pushoverDefaults')}</h3>
          <p className="max-w-prose text-xs text-muted-foreground">
            {t('partnerNotifications.pushoverDescription')}
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <SavedSecretInput
            disabled={locked}
            value={data.pushoverAppToken}
            onChange={pushoverAppToken => set({ pushoverAppToken })}
            label={t('partnerNotifications.applicationToken')}
            labelAddon={<SettingBadge fieldId="notifications.pushoverAppToken" />}
            testId="partner-notifications-pushover-token"
            notSetPlaceholder={t('partnerNotifications.notSet')}
            maxLength={30}
          >
            <InheritanceLine fieldId="notifications.pushoverAppToken" />
          </SavedSecretInput>
          <SavedSecretInput
            disabled={locked}
            value={data.pushoverDefaultUser}
            onChange={pushoverDefaultUser => set({ pushoverDefaultUser })}
            label={t('partnerNotifications.defaultUserKey')}
            labelAddon={<SettingBadge fieldId="notifications.pushoverDefaultUser" />}
            testId="partner-notifications-pushover-user"
            notSetPlaceholder={t('partnerNotifications.notSet')}
            maxLength={30}
          >
            <InheritanceLine fieldId="notifications.pushoverDefaultUser" />
          </SavedSecretInput>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <FieldLabel htmlFor="partner-notifications-pushover-sound" fieldId="notifications.pushoverDefaultSound">{t('partnerNotifications.defaultSound')}</FieldLabel>
            <input
              disabled={locked}
              id="partner-notifications-pushover-sound"
              type="text"
              value={data.pushoverDefaultSound ?? ''}
              onChange={e => set({ pushoverDefaultSound: e.target.value || undefined })}
              placeholder={t('partnerNotifications.soundPlaceholder')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
            <InheritanceLine fieldId="notifications.pushoverDefaultSound" />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <FieldLabel htmlFor="partner-notifications-pushover-priority" fieldId="notifications.pushoverDefaultPriority">{t('partnerNotifications.defaultPriority')}</FieldLabel>
            <select
              disabled={locked}
              id="partner-notifications-pushover-priority"
              value={data.pushoverDefaultPriority ?? ''}
              onChange={e =>
                set({
                  pushoverDefaultPriority:
                    e.target.value === ''
                      ? undefined
                      : (Number(e.target.value) as InheritableNotificationSettings['pushoverDefaultPriority'])
                })
              }
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="">{t('partnerNotifications.notSet')}</option>
              <option value={-2}>{t('partnerNotifications.priorities.lowest')}</option>
              <option value={-1}>{t('partnerNotifications.priorities.low')}</option>
              <option value={0}>{t('partnerNotifications.priorities.normal')}</option>
              <option value={1}>{t('partnerNotifications.priorities.high')}</option>
              <option value={2}>{t('partnerNotifications.priorities.emergency')}</option>
            </select>
            <InheritanceLine fieldId="notifications.pushoverDefaultPriority" />
          </div>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input
            disabled={locked}
            type="checkbox"
            checked={data.pushoverTicketAssignmentFallback === true}
            onChange={e => set({ pushoverTicketAssignmentFallback: e.target.checked })}
            className="mt-0.5"
            data-testid="partner-notifications-pushover-ticket-assignment-fallback"
          />
          <span>
            <span className="font-medium">{t('partnerNotifications.pushoverTicketAssignmentFallback')}</span>
            <span className="block text-xs text-muted-foreground">{t('partnerNotifications.pushoverTicketAssignmentFallbackHelp')}</span>
          </span>
        </label>
      </div>
    </div>
  );
}
