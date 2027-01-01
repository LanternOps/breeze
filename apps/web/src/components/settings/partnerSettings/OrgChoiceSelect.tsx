import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

type Props = {
  id: string;
  value: boolean | undefined;
  onChange: (value: boolean | undefined) => void;
  className?: string;
  disabled?: boolean;
};

/**
 * A yes/no partner setting that an organization can also have. Any stored
 * value, `false` included, takes the choice away from the organizations, so
 * "not set" is an option of its own.
 */
export default function OrgChoiceSelect({ id, value, onChange, className = '', disabled = false }: Props) {
  const { t } = useTranslation('settings');
  return (
    <select
      id={id}
      data-testid={id}
      disabled={disabled}
      value={value === undefined ? '' : value ? 'yes' : 'no'}
      onChange={e => onChange(e.target.value === '' ? undefined : e.target.value === 'yes')}
      className={`h-10 w-full rounded-md border bg-background px-3 text-sm ${className}`}
    >
      <option value="">{t('partnerSettingsPage.orgChoice.notSet')}</option>
      <option value="yes">{t('partnerSettingsPage.orgChoice.yes')}</option>
      <option value="no">{t('partnerSettingsPage.orgChoice.no')}</option>
    </select>
  );
}
