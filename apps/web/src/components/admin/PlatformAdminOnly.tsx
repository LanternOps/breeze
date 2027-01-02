import { useTranslation } from 'react-i18next';
import { PageHeader, type PageHeaderProps } from '../shared/PageHeader';
import { AccessDenied } from '../shared/states';
// Initializes the shared i18next singleton before the island renders translated text.
import '../../lib/i18n';

interface PlatformAdminOnlyProps extends Pick<PageHeaderProps, 'title' | 'icon' | 'badge'> {
  /**
   * The session ended. `fetchWithAuth` takes the person to the sign-in page; until then,
   * and when the server refuses a token that was just renewed, they are asked to sign in
   * and not told that a right is missing.
   */
  signedOut?: boolean;
  testId: string;
}

/** A page of platform administration for a person who may not open it: the title of the page, and what is missing. */
export function PlatformAdminOnly({ signedOut = false, testId, ...heading }: PlatformAdminOnlyProps) {
  const { t } = useTranslation('admin');
  return (
    <div className="space-y-6">
      <PageHeader {...heading} />
      {signedOut
        ? <p role="alert" className="rounded-lg border bg-card p-6" data-testid={testId}>{t('admin.trustQueue.requiresPlatformAdmin')}</p>
        : <AccessDenied testId={testId} message={t('admin.platformAdminOnly')} />}
    </div>
  );
}
