import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import type { Read } from '../shared/states/useRead';
import { fieldLabel } from './filterFields';
import type { TargetCount } from './useTargetCount';

/** The number in words: exact, with its organizations when it covers all of them, or only a lower bound. */
export function TargetCountText({ count, allOrgs = false }: { count: TargetCount; allOrgs?: boolean }): JSX.Element {
  const { t } = useTranslation('common');
  if (count.refused) {
    const { fields } = count.refused;
    return (
      <span data-testid="target-count-refused">
        {fields.length > 0
          ? t('filters.targets.count.refusedFields', { fields: fields.map(fieldLabel).join(', ') })
          : t('filters.targets.count.refusedGroup')}
      </span>
    );
  }
  const devices = t('filters.targets.count.devices', { count: count.devices });
  let text = devices;
  if (count.partial && allOrgs) text = t('filters.targets.count.atLeastOrganizations', { devices });
  else if (count.partial) text = t('filters.targets.count.atLeastSites', { devices });
  else if (allOrgs && count.organizations) text = t('filters.targets.count.inOrganizations', { devices, count: count.organizations });
  return <span data-testid="target-count">{text}</span>;
}

/** Said where a number would stand while it is not known whose devices to count. */
export function TargetCountNoOrganization(): JSX.Element {
  const { t } = useTranslation('common');
  return <span data-testid="target-count-no-organization">{t('filters.targets.count.chooseOrganization')}</span>;
}

/** A count and its states: never 0 for a number that is not known. */
export function TargetCountRegion({ read, allOrgs }: { read: Read<TargetCount>; allOrgs?: boolean }): JSX.Element {
  const { t } = useTranslation('common');
  return (
    <StateRegion label={t('filters.targets.count.label')}>
      {read.data ? (
        <TargetCountText count={read.data} allOrgs={allOrgs} />
      ) : read.error ? (
        <ErrorState
          size="sm"
          title={t('filters.targets.count.failed')}
          message={read.error.message}
          kind={read.error.kind === 'timeout' ? 'timeout' : 'error'}
          onRetry={read.reload}
          testId="target-count-error"
        />
      ) : (
        <LoadingState layout="block" rows={1} label={t('filters.targets.count.loading')} testId="target-count-loading" />
      )}
    </StateRegion>
  );
}
