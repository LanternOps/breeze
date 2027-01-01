import type { JSX, MouseEvent } from 'react';
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

type Props = {
  testId: string;
  level: 'organization' | 'partner';
  /** Opens the partner's sender tab. Left out when the person cannot see it. */
  onOpenSenderAddresses?: () => void;
};

const LINK = 'font-medium text-primary underline underline-offset-4';

/**
 * The sender, mail server, Slack, webhook and alert type settings of an
 * organization and of the partner were stored, but nothing ever sent with them,
 * so no page offers them any more. This line says where alerts and the sender
 * of emails are set.
 */
export default function NotificationSettingsUnusedNote({ testId, level, onOpenSenderAddresses }: Props): JSX.Element {
  const { t } = useTranslation('settings');
  const openSender = (event: MouseEvent) => {
    // Modified clicks do their native thing (new tab, etc.).
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpenSenderAddresses?.();
  };
  return (
    <div role="note" data-testid={testId} className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <p>
        {level === 'partner' ? t('notificationSettingsUnused.partnerText') : t('notificationSettingsUnused.text')}{' '}
        <a href="/alerts/delivery" className={LINK}>{t('notificationSettingsUnused.link')}</a>
        {onOpenSenderAddresses && (
          <>
            {' '}{t('notificationSettingsUnused.senderText')}{' '}
            <a href="/settings/partner#sending-domains" onClick={openSender} className={LINK}>
              {t('partnerSettingsPage.tabs.sendingDomains.label')}
            </a>
          </>
        )}
      </p>
    </div>
  );
}
