import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { EntityLink } from '../../shared/EntityLink';
import { getFleetRequest, type FleetRequestDetail } from '../../../lib/api/softwareDeploymentRequests';
import { statusConfig } from '../DeploymentList';

export interface FleetRequestViewProps {
  requestId: string;
  onBack: () => void;
  /** The deployment with its organization: the server reads a deployment in one organization. */
  onSelectDeployment?: (id: string, orgId: string) => void;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'missing' }
  | { status: 'ready'; detail: FleetRequestDetail };

/** One fleet request: its deployments grouped by organization. */
export default function FleetRequestView({ requestId, onBack, onSelectDeployment }: FleetRequestViewProps) {
  const { t } = useTranslation(['policies', 'common']);
  const [state, setState] = useState<LoadState>({ status: 'loading' });

  const load = useCallback(async () => {
    setState({ status: 'loading' });
    try {
      const detail = await getFleetRequest(requestId);
      setState(detail ? { status: 'ready', detail } : { status: 'missing' });
    } catch (err) {
      console.error('[FleetRequestView] fleet request failed to load', err);
      setState({ status: 'error' });
    }
  }, [requestId]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-6" data-testid="fleet-request-view">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          data-testid="fleet-request-back"
          onClick={onBack}
          className="inline-flex h-9 items-center rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
        >
          {t('common:actions.back')}
        </button>
        <h1 className="text-xl font-semibold tracking-tight">
          {state.status === 'ready' ? state.detail.name : t('policies:software.fleetDeployment.request.title')}
        </h1>
      </div>

      {state.status === 'loading' && (
        <div className="flex items-center justify-center gap-2 rounded-md border p-6 text-sm text-muted-foreground" data-testid="fleet-request-loading">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('policies:software.fleetDeployment.request.loading')}
        </div>
      )}
      {state.status === 'error' && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-6 text-center">
          <p className="text-sm text-destructive">{t('policies:software.fleetDeployment.request.loadFailed')}</p>
          <button
            type="button"
            data-testid="fleet-request-retry"
            onClick={() => void load()}
            className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {state.status === 'missing' && (
        <p className="rounded-md border p-6 text-center text-sm text-muted-foreground" data-testid="fleet-request-missing">
          {t('policies:software.fleetDeployment.request.notFound')}
        </p>
      )}
      {state.status === 'ready' &&
        state.detail.organizations.map((org) => (
          <section key={org.orgId} className="rounded-lg border bg-card p-4 shadow-xs" data-testid={`fleet-request-org-${org.orgId}`}>
            <h2 className="text-sm font-semibold">
              <EntityLink kind="org" id={org.orgId} name={org.orgName} />
            </h2>
            <ul className="mt-3 divide-y rounded-md border">
              {org.deployments.map((deployment) => {
                const status = statusConfig[deployment.status] ?? statusConfig.pending;
                const StatusIcon = status.icon;
                return (
                  <li key={deployment.id}>
                    <button
                      type="button"
                      data-testid={`fleet-request-deployment-${deployment.id}`}
                      disabled={!onSelectDeployment}
                      onClick={() => onSelectDeployment?.(deployment.id, org.orgId)}
                      className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm hover:bg-muted/40 disabled:cursor-default disabled:hover:bg-transparent"
                    >
                      <span className="font-medium">{deployment.name ?? deployment.id}</span>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium',
                          status.color,
                        )}
                      >
                        <StatusIcon className="h-3.5 w-3.5" />
                        {t(/* i18n-dynamic */ status.labelKey)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
    </div>
  );
}
