import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDate } from '@/lib/dateTimeFormat';
import { useAuthStore } from '@/stores/auth';

/** A printed sheet of recovery codes lies in a drawer for years: it says what they open, for whom, and from which day they are. */
export function RecoveryCodesOnPaper() {
  const { t } = useTranslation('settings');
  const email = useAuthStore((s) => s.user?.email);
  const [day] = useState(() => new Date());
  return (
    <div className="hidden text-sm print:block" data-testid="recovery-codes-on-paper">
      {email && <p className="[overflow-wrap:anywhere]">{t('mFASettings.onPaper.account', { account: email })}</p>}
      <p>{t('mFASettings.onPaper.day', { date: formatDate(day) })}</p>
    </div>
  );
}
