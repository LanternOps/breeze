import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EntityLink } from '../../shared/EntityLink';
import type { FleetPreview } from '../../../lib/api/softwareDeploymentRequests';

export type FleetPreviewState =
  | { status: 'loading' }
  | { status: 'error'; message: string; warnings: string[] }
  | { status: 'ready'; preview: FleetPreview };

/** The review step's targets box in fleet mode: the chosen groups (`children`) and what the request would reach, per organization. */
export default function FleetDeploymentReview({ state, children }: { state: FleetPreviewState; children?: ReactNode }) {
  const { t } = useTranslation('policies');
  return (
    <div className="rounded-md border bg-muted/30 p-4" data-testid="deployment-fleet-preview">
      <p className="text-xs uppercase text-muted-foreground">{t('software.fleetDeployment.review.title')}</p>
      {children}
      {state.status === 'loading' && (
        <p className="mt-2 flex items-center gap-2 text-sm text-muted-foreground" data-testid="deployment-fleet-preview-loading">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('software.fleetDeployment.review.loading')}
        </p>
      )}
      {state.status === 'error' && (
        <div className="mt-2 space-y-2" role="alert" data-testid="deployment-fleet-preview-error">
          <p className="text-sm text-destructive">{state.message}</p>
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
    </div>
  );
}
