import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { EntityLink } from '../../shared/EntityLink';
import { ErrorState, LoadingState, StateRegion } from '../../shared/states';
import type { FleetPreview } from '../../../lib/api/softwareDeploymentRequests';

export type FleetPreviewState =
  | { status: 'loading' }
  /** `retryable`: the same request can succeed later; a refused one cannot. */
  | { status: 'error'; message: string; warnings: string[]; retryable: boolean }
  | { status: 'ready'; preview: FleetPreview };

/** The review step's targets box in fleet mode: the chosen groups (`children`) and what the request would reach, per organization. */
export default function FleetDeploymentReview({ state, onRetry, children }: { state: FleetPreviewState; onRetry(): void; children?: ReactNode }) {
  const { t } = useTranslation('policies');
  return (
    <div className="rounded-md border bg-muted/30 p-4" data-testid="deployment-fleet-preview">
      <p className="text-xs uppercase text-muted-foreground">{t('software.fleetDeployment.review.title')}</p>
      {children}
      <StateRegion label={t('software.fleetDeployment.review.title')}>
      {state.status === 'loading' && (
        <div className="mt-2">
          <LoadingState layout="block" label={t('software.fleetDeployment.review.loading')} testId="deployment-fleet-preview-loading" />
        </div>
      )}
      {state.status === 'error' && (
        <div className="mt-2 space-y-2">
          <ErrorState
            size="sm"
            title={state.message}
            onRetry={state.retryable ? onRetry : undefined}
            testId="deployment-fleet-preview-error"
          />
          {state.warnings.map((warning) => (
            <p key={warning} className="text-xs text-muted-foreground">{warning}</p>
          ))}
        </div>
      )}
      {state.status === 'ready' && (
        <div className="mt-2 space-y-2">
          <p className="text-sm font-semibold" data-testid="deployment-fleet-preview-total">
            {t('software.deploymentWizard.deviceCount', { count: state.preview.deviceCount })}
            {' · '}
            {t('software.fleetDeployment.organizationCount', { count: state.preview.organizations.length })}
          </p>
          <ul className="divide-y rounded-md border bg-background">
            {state.preview.organizations.map((org) => (
              <li
                key={org.orgId}
                className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                data-testid={`deployment-fleet-preview-org-${org.orgId}`}
              >
                <EntityLink kind="org" id={org.orgId} name={org.orgName} />
                <span className="text-muted-foreground">
                  {t('software.deploymentWizard.deviceCount', { count: org.deviceCount })}
                </span>
              </li>
            ))}
          </ul>
          {state.preview.warnings.map((warning) => (
            <p key={warning} className="text-xs text-amber-700 dark:text-amber-400" data-testid="deployment-fleet-preview-warning">
              {warning}
            </p>
          ))}
        </div>
      )}
      </StateRegion>
    </div>
  );
}
