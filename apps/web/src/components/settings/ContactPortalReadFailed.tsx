import { useTranslation } from 'react-i18next';
import ReadFailedLine from '../shared/ReadFailedLine';
import type { ContactPortalAccess } from './contactPortalAccess';

/** Above the contacts: why the column "Portal" and "Give portal access" are not there, with a Retry. */
export default function ContactPortalReadFailed({ portal }: { portal: Pick<ContactPortalAccess, 'failed' | 'reload'> }) {
  const { t } = useTranslation('settings');
  return (
    <ReadFailedLine
      label={t('contactsCard.portal.column')}
      message={t('contactsCard.portal.notRead')}
      onReadAgain={portal.failed ? portal.reload : undefined}
      variant="warning"
      testId="org-contacts-portal-error"
    />
  );
}
