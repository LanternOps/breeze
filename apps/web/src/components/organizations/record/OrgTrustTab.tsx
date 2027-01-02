import type { ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorState, LoadingState, StateRegion } from '@/components/shared/states';
import { useLoadedCode } from '@/lib/useLoadedCode';
import type { OrgFetch } from './orgRecordFetch';

interface Props { orgId: string; orgFetch: OrgFetch }

const load = () => import('@/components/trustCenter/TrustCenterTab').then((file) => file.default);

/** The Trust Center tab. It is the only one with the text editor, so its code is loaded when it is opened. */
export default function OrgTrustTab(props: Props) {
  const { t } = useTranslation(['organizations', 'common']);
  const { code: TrustCenterTab, failed, retry } = useLoadedCode<ComponentType<Props>>(load, true);
  return (
    <StateRegion label={t('orgRecord.tabs.trust')}>
      {TrustCenterTab && <TrustCenterTab {...props} />}
      {!TrustCenterTab && !failed && <LoadingState layout="block" label={t('orgRecord.trust.loading')} testId="trust-loading" />}
      {failed && (
        <ErrorState
          testId="trust-code-error"
          title={t('orgRecord.trust.loadFailed')}
          hint={t('common:stateParts.code.loadFailedHint')}
          onRetry={retry}
        />
      )}
    </StateRegion>
  );
}
