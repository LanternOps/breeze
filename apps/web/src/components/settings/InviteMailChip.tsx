import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import { STATUS_CHIP } from './statusChip';

/**
 * Whether the mail of an open invitation went out, as the user lists of the API
 * report it. `null` (or a field an older API does not send): nothing to say.
 */
export type InviteMail = 'sent' | 'pending' | 'not_sent' | null;

/** Beside "Invited", only when there is something to know: the mail did not go out, or not yet. */
export function InviteMailChip({ state, testId, className }: { state?: InviteMail; testId: string; className?: string }) {
  const { t } = useTranslation('settings');
  if (state !== 'not_sent' && state !== 'pending') return null;
  return (
    <span
      data-testid={testId}
      title={state === 'not_sent' ? t('inviteMail.notSentHint') : t('inviteMail.pendingHint')}
      className={cn(
        'inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium',
        className,
        state === 'not_sent' ? STATUS_CHIP.destructive : STATUS_CHIP.neutral,
      )}
    >
      {state === 'not_sent' ? t('inviteMail.notSent') : t('inviteMail.pending')}
    </span>
  );
}
