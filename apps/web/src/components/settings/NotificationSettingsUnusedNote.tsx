import type { JSX } from 'react';
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

/**
 * The sender, mail server, Slack and webhook settings of an organization and of
 * the partner are stored, but no code sends with them. Say so where they are
 * edited, and point at what does send alerts.
 */
export default function NotificationSettingsUnusedNote({ testId }: { testId: string }): JSX.Element {
  const { t } = useTranslation('settings');
  return (
    <div role="note" data-testid={testId} className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <p>
        {t('notificationSettingsUnused.text')}{' '}
        <a href="/alerts/delivery" className="font-medium text-primary underline underline-offset-4">
          {t('notificationSettingsUnused.link')}
        </a>
      </p>
    </div>
  );
}
