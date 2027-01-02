import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { handleActionError } from '../../lib/runAction';
import { inboundSaveRefusal, turnOnInbound, useInboundSwitch } from './inboundEmailConfig';
import { useMayChange } from './PermissionFieldset';

/**
 * While email-to-ticket is off the server takes the mail and makes no ticket of it,
 * and turning it on later brings none of it back. Nothing is shown while that is not known.
 */
export default function InboundOffNote({ where, className = '' }: {
  where: 'address' | 'mailboxes' | 'm365' | 'gmail';
  className?: string;
}) {
  const { t } = useTranslation('settings');
  const { enabled, saving } = useInboundSwitch();
  const mayChange = useMayChange('organizations', 'write', { partnerWide: true });
  const ref = useRef<HTMLParagraphElement>(null);
  if (enabled !== false) return null;

  const turnOn = async () => {
    // The note goes with the change: its place takes the focus from the button.
    const place = ref.current?.closest<HTMLElement>('li, section');
    try {
      const sent = await turnOnInbound({
        errorFallback: t('inboundEmail.saveError'),
        successMessage: t('inboundEmail.off.turnedOn'),
        friendly: inboundSaveRefusal(t),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
      });
      if (!sent || !place) return;
      const held = document.activeElement;
      if (held && held !== document.body && !ref.current?.contains(held)) return;
      place.tabIndex = -1;
      place.focus();
    } catch (err) {
      handleActionError(err, t('inboundEmail.saveError'));
    }
  };

  return (
    <p ref={ref} data-testid="inbound-off" className={`text-xs text-warning-ink ${className}`}>
      {t(/* i18n-dynamic */ `inboundEmail.off.${where}`)}{' '}
      {mayChange ? (
        <button
          type="button"
          onClick={() => void turnOn()}
          // Not `disabled`: the focus stays here when the save is refused.
          aria-disabled={saving || undefined}
          className="font-medium underline aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="inbound-off-turn-on"
        >
          {t('inboundEmail.off.turnOn')}
        </button>
      ) : (
        t('inboundEmail.off.askSomebody')
      )}
    </p>
  );
}
