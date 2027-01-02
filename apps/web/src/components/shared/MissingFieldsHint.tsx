import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { formatList } from '../../lib/i18n/format';

interface Props {
  /** Point the disabled button's `aria-describedby` here. */
  id: string;
  /** The fields as the form labels them. Nothing is shown when the list is empty. */
  fields: string[];
  testId?: string;
}

/** Why a submit button is off: the fields that still need a value. */
export default function MissingFieldsHint({ id, fields, testId }: Props) {
  const { t } = useTranslation('common');
  if (fields.length === 0) return null;
  return (
    <p id={id} className="text-xs text-muted-foreground" data-testid={testId}>
      {t('states.missingFields', { fields: formatList(fields) })}
    </p>
  );
}
