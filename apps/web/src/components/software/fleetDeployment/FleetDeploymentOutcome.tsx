import { CheckCircle, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EntityLink } from '../../shared/EntityLink';
import type { FleetOrgOutcome } from '../../../lib/api/softwareDeploymentRequests';

export interface FleetDeploymentOutcomeProps {
  organizations: FleetOrgOutcome[];
  warnings?: string[];
  /** True while a resend is in flight; the retry button is disabled and shows progress. */
  retrying?: boolean;
  /** Resend the same request (same request id): the server creates only the organizations without a deployment. */
  onRetry: () => void;
  onViewRequest: () => void;
  onStartNew: () => void;
}

const OUTCOME_TONE: Record<FleetOrgOutcome['outcome'], string> = {
  created: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700',
  existing: 'border-slate-500/40 bg-slate-500/10 text-slate-700',
  failed: 'border-red-500/40 bg-red-500/10 text-red-700',
  not_created: 'border-amber-500/40 bg-amber-500/10 text-amber-700',
};

/** The per-organization results of a fleet request, with a retry for the organizations that got no deployment. */
export default function FleetDeploymentOutcome({
  organizations,
  warnings = [],
  retrying = false,
  onRetry,
  onViewRequest,
  onStartNew,
}: FleetDeploymentOutcomeProps) {
  const { t } = useTranslation('policies');
  const canRetry = organizations.some((org) => org.outcome === 'not_created');
  const anyDeployment = organizations.some((org) => org.outcome !== 'not_created');
  return (
    <div className="space-y-4 rounded-lg border bg-card p-6 shadow-xs" data-testid="deployment-fleet-outcome">
      <div className="flex items-center gap-2">
        <CheckCircle className="h-5 w-5 text-primary" />
        <h2 className="text-lg font-semibold">
          {anyDeployment
            ? t('software.fleetDeployment.outcome.title')
            : t('software.fleetDeployment.outcome.titleNone')}
        </h2>
      </div>
      <ul className="divide-y rounded-md border">
        {organizations.map((org) => (
          <li
            key={org.orgId}
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
            data-testid={`deployment-fleet-outcome-org-${org.orgId}`}
          >
            <div className="min-w-0">
              <EntityLink kind="org" id={org.orgId} name={org.orgName} />
              <p className="text-xs text-muted-foreground">
                {t('software.deploymentWizard.deviceCount', { count: org.deviceCount })}
                {org.message ? ` · ${org.message}` : ''}
              </p>
            </div>
            <span
              className={`rounded-full border px-2.5 py-1 text-xs font-medium ${OUTCOME_TONE[org.outcome]}`}
              data-testid={`deployment-fleet-outcome-kind-${org.orgId}`}
            >
              {org.outcome === 'created' && t('software.fleetDeployment.outcome.created')}
              {org.outcome === 'existing' && t('software.fleetDeployment.outcome.existing')}
              {org.outcome === 'failed' && t('software.fleetDeployment.outcome.failed')}
              {org.outcome === 'not_created' && t('software.fleetDeployment.outcome.notCreated')}
            </span>
          </li>
        ))}
      </ul>
      {warnings.map((warning) => (
        <p key={warning} className="text-xs text-amber-700 dark:text-amber-400">{warning}</p>
      ))}
      <p className="text-xs text-muted-foreground">
        {t('software.fleetDeployment.policyHint.text')}{' '}
        <a href="/software#policies" className="underline underline-offset-4" data-testid="deployment-fleet-policy-link">
          {t('software.fleetDeployment.policyHint.link')}
        </a>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {canRetry && (
          <button
            type="button"
            data-testid="deployment-fleet-retry"
            disabled={retrying}
            onClick={onRetry}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {retrying && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('software.fleetDeployment.outcome.retry')}
          </button>
        )}
        {anyDeployment && (
          <button
            type="button"
            data-testid="deployment-fleet-view-request"
            onClick={onViewRequest}
            className="inline-flex h-10 items-center justify-center rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
          >
            {t('software.fleetDeployment.outcome.viewRequest')}
          </button>
        )}
        <button
          type="button"
          data-testid="deployment-fleet-start-new"
          disabled={retrying}
          onClick={onStartNew}
          className="inline-flex h-10 items-center justify-center rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
        >
          {t('software.fleetDeployment.outcome.startNew')}
        </button>
      </div>
    </div>
  );
}
