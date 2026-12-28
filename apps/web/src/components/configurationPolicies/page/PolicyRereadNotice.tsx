import { i18n } from '@/lib/i18n';
import { ErrorState, type LoadError } from '../../shared/states';

type PolicyRereadNoticeProps = {
  /** What the server answered: `forbidden` or `notFound`. */
  refusal: LoadError;
  busy: boolean;
  onRetry: () => void;
};

/**
 * A re-read of the policy was refused while something on the page is unsaved.
 * The page stays, so that a refusal that passes costs no work; this says what
 * the server answered.
 */
export default function PolicyRereadNotice({ refusal, busy, onRetry }: PolicyRereadNoticeProps) {
  const notFound = refusal.kind === 'notFound';
  return (
    <ErrorState
      size="sm"
      title={
        notFound
          ? i18n.t('common:stateParts.notFound.title', { object: i18n.t('policies:policyRecord.object') })
          : i18n.t('common:shared.accessDenied.title')
      }
      message={
        refusal.message ??
        (notFound ? i18n.t('common:stateParts.notFound.description') : i18n.t('common:shared.accessDenied.message'))
      }
      hint={i18n.t('policies:policyRecord.unsavedKept')}
      busy={busy}
      onRetry={onRetry}
      testId="config-policy-reread-refused"
    />
  );
}
