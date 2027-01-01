import type { InheritableNotificationSettings } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import NotificationSettingsUnusedNote from './NotificationSettingsUnusedNote';
import SavedSecretInput from './SavedSecretInput';
import FieldLabel from './partnerSettings/FieldLabel';
import SettingBadge from './partnerSettings/SettingBadge';
import InheritanceLine from './partnerSettings/InheritanceLine';

type Props = {
  data: InheritableNotificationSettings;
  onChange: (data: InheritableNotificationSettings) => void;
  /** Opens the sender tab; left out when the person cannot see that tab. */
  onOpenSenderAddresses?: () => void;
};

/**
 * The Pushover defaults. `data` also holds the sender, mail server, Slack and
 * webhook values a partner stored earlier. Nothing uses them and no field shows
 * them, but the API replaces the whole block on save, so every change must
 * carry them along unchanged.
 */
export default function PartnerNotificationsTab({ data, onChange, onOpenSenderAddresses }: Props) {
  const { t } = useTranslation('settings');
  const set = (patch: Partial<InheritableNotificationSettings>) =>
    onChange({ ...data, ...patch });

  return (
    <div className="space-y-6">
      <NotificationSettingsUnusedNote testId="partner-notifications-elsewhere" level="partner" onOpenSenderAddresses={onOpenSenderAddresses} />

      {/* Pushover defaults */}
      <div className="space-y-4">
        <div>
          <h3 className="text-sm font-semibold">{t('partnerNotifications.pushoverDefaults')}</h3>
          <p className="max-w-prose text-xs text-muted-foreground">
            {t('partnerNotifications.pushoverDescription')}
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <SavedSecretInput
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
