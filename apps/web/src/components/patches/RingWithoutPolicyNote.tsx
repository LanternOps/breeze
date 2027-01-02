import { useTranslation } from 'react-i18next';

/** A ring takes effect only through a configuration policy that selects it (#15182). */
export default function RingWithoutPolicyNote({ className = '' }: { className?: string }) {
  const { t } = useTranslation('patches');
  return (
    <p data-testid="ring-without-policy" className={`text-xs text-warning-ink ${className}`}>
      {t('ringWithoutPolicy.message')}{' '}
      <a href="/configuration-policies" className="font-medium underline">{t('ringWithoutPolicy.link')}</a>
    </p>
  );
}
