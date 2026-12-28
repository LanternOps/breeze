import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Layers } from 'lucide-react';
import { alertTicketingSchemaFor, isOrgImportCapableProvider, psaProviderIdSchema, type PsaProviderId } from '@breeze/shared';
import { FilterSelect } from '../shared/FilterSelect';

// Derived from the single-source provider list in @breeze/shared.
export type PsaProvider = PsaProviderId;

export type PsaConnectionStatus = 'active' | 'paused' | 'error';

export type PsaConnection = {
  id: string;
  provider: PsaProvider;
  name: string;
  status: PsaConnectionStatus;
  /**
   * 'partner' = partner-wide ("All orgs"): the MSP's own PSA, shared by every
   * organization under the partner (epic #2135). Optional so older cached
   * payloads keep rendering as org-owned.
   */
  ownerScope?: 'organization' | 'partner';
};

/** Only these connections can create alert tickets, so only for them Pause stops something. */
export function createsAlertTickets(connection: PsaConnection): boolean {
  const provider = psaProviderIdSchema.safeParse(connection.provider);
  return connection.ownerScope === 'partner' && provider.success && alertTicketingSchemaFor(provider.data) !== null;
}

type PsaConnectionListProps = {
  connections: PsaConnection[];
  /**
   * True for a partner-wide connection the caller may see but not mutate
   * (epic #2135). Row actions are disabled with a tooltip instead of letting
   * the click land on the server's 403.
   */
  isLockedPartnerWide?: (connection: PsaConnection) => boolean;
  onEdit?: (connection: PsaConnection) => void;
  onToggleStatus?: (connection: PsaConnection, newStatus: 'active' | 'paused') => void;
  onDelete?: (connection: PsaConnection) => void;
  /**
   * Opens the company-import modal (#3246). The action is rendered only for a
   * provider whose adapter can enumerate companies — Jira is an issue tracker
   * with no company object, so the route would answer 400.
   */
  onImportCompanies?: (connection: PsaConnection) => void;
};

const providerMeta: Record<PsaProvider, { label: string; className: string }> = {
  jira: {
    label: 'Jira',
    className: 'bg-blue-500/10 text-blue-600'
  },
  servicenow: {
    label: 'ServiceNow',
    className: 'bg-emerald-500/10 text-emerald-600'
  },
  connectwise: {
    label: 'ConnectWise',
    className: 'bg-indigo-500/10 text-indigo-600'
  },
  autotask: {
    label: 'Autotask',
    className: 'bg-orange-500/10 text-orange-600'
  },
  freshservice: {
    label: 'Freshservice',
    className: 'bg-lime-500/10 text-lime-600'
  },
  zendesk: {
    label: 'Zendesk',
    className: 'bg-teal-500/10 text-teal-600'
  }
};

const statusConfig: Record<PsaConnectionStatus, { labelKey: string; className: string }> = {
  active: {
    labelKey: 'states.active',
    className: 'border-green-200 bg-green-50 text-green-700 dark:border-green-800 dark:bg-green-950 dark:text-green-400'
  },
  paused: {
    labelKey: 'longTail.psa.PsaConnectionList.status.paused',
    className: 'border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400'
  },
  error: {
    labelKey: 'states.error',
    className: 'border-destructive/40 bg-destructive/10 text-destructive'
  }
};

const ProviderIcon = ({ provider }: { provider: PsaProvider }) => {
  const meta = providerMeta[provider];

  const icon = (() => {
    switch (provider) {
      case 'jira':
        return (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
            <path d="M12 3l6 6-6 6-6-6 6-6z" />
          </svg>
        );
      case 'servicenow':
        return (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.6 4.6l2.1 2.1M17.3 17.3l2.1 2.1M4.6 19.4l2.1-2.1M17.3 6.7l2.1-2.1" />
          </svg>
        );
      case 'connectwise':
        return (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
            <path d="M8 8a4 4 0 015.657 0l1.172 1.172a4 4 0 010 5.657" />
            <path d="M16 16a4 4 0 01-5.657 0L9.17 14.828a4 4 0 010-5.657" />
          </svg>
        );
      case 'autotask':
        return (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
            <path d="M13 2L3 14h7l-1 8 10-12h-7l1-8z" />
          </svg>
        );
      case 'freshservice':
        return (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
            <path d="M5 18c6 0 12-6 14-12-6 2-12 8-12 14 0 2 2 4 4 4 4 0 8-4 10-10" />
          </svg>
        );
      case 'zendesk':
        return (
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
            <path d="M4 5h16l-16 14h16" />
          </svg>
        );
      default:
        return null;
    }
  })();

  return (
    <span className={`flex h-8 w-8 items-center justify-center rounded-full ${meta.className}`}>
      {icon}
    </span>
  );
};

export default function PsaConnectionList({
  connections,
  onEdit,
  onToggleStatus,
  onDelete,
  onImportCompanies,
  isLockedPartnerWide
}: PsaConnectionListProps) {
  const { t } = useTranslation('common');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<PsaConnectionStatus | 'all'>('all');

  const statusOptions = useMemo(() => {
    const uniqueStatuses = Array.from(new Set(connections.map(connection => connection.status)));
    return ['all', ...uniqueStatuses] as const;
  }, [connections]);

  const filteredConnections = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return connections.filter(connection => {
      const matchesQuery = normalizedQuery.length === 0
        ? true
        : connection.name.toLowerCase().includes(normalizedQuery) ||
          providerMeta[connection.provider].label.toLowerCase().includes(normalizedQuery);
      const matchesStatus = statusFilter === 'all' ? true : connection.status === statusFilter;

      return matchesQuery && matchesStatus;
    });
  }, [connections, query, statusFilter]);

  // An action is offered when the page hands it down; with none of them, the column goes.
  const hasActions = Boolean(onEdit || onToggleStatus || onDelete || onImportCompanies);

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('longTail.psa.PsaConnectionList.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('longTail.psa.PsaConnectionList.connectionCount', { filtered: filteredConnections.length, total: connections.length })}
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="search"
            placeholder={t('longTail.psa.PsaConnectionList.searchPlaceholder')}
            value={query}
            onChange={event => setQuery(event.target.value)}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-56"
          />
          <FilterSelect
            label={t('longTail.psa.PsaConnectionList.filters.statusFilterLabel')}
            value={statusFilter}
            onChange={event => setStatusFilter(event.target.value as PsaConnectionStatus | 'all')}
            className="w-full sm:w-40"
          >
            {statusOptions.map(status => (
              <option key={status} value={status}>
                {status === 'all' ? t('longTail.psa.PsaConnectionList.filters.allStatuses') : t(/* i18n-dynamic */ (statusConfig[status as PsaConnectionStatus] ?? statusConfig.active).labelKey)}
              </option>
            ))}
          </FilterSelect>
        </div>
      </div>

      {connections.length > 0 && (
        <p className="mt-4 text-sm text-muted-foreground" data-testid="psa-pause-help">
          {connections.some(createsAlertTickets)
            ? t('longTail.psa.PsaConnectionList.pauseHelp')
            : t('longTail.psa.PsaConnectionList.pauseHelpNoTickets')}
        </p>
      )}

      <div className="mt-6 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('longTail.psa.PsaConnectionList.headers.provider')}</th>
              <th className="px-4 py-3">{t('longTail.psa.PsaConnectionList.headers.connection')}</th>
              <th className="px-4 py-3">{t('common:labels.status')}</th>
              {hasActions && <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>}
            </tr>
          </thead>
          <tbody className="divide-y">
            {filteredConnections.length === 0 ? (
              <tr>
                <td colSpan={hasActions ? 4 : 3} className="px-4 py-12 text-center">
                  <div className="space-y-2">
                    <div className="mx-auto h-12 w-12 rounded-full bg-muted flex items-center justify-center">
                      <svg
                        className="h-6 w-6 text-muted-foreground"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={1.5}
                          d="M12 6v6l4 2M20 12a8 8 0 11-16 0 8 8 0 0116 0z"
                        />
                      </svg>
                    </div>
                    <p className="text-sm font-medium text-muted-foreground">{t('longTail.psa.PsaConnectionList.empty.title')}</p>
                    <p className="text-sm text-muted-foreground">
                      {connections.length === 0
                        ? t('longTail.psa.PsaConnectionList.empty.noConnections')
                        : t('longTail.psa.PsaConnectionList.empty.noMatches')}
                    </p>
                  </div>
                </td>
              </tr>
            ) : (
              filteredConnections.map(connection => {
                // Defensive fallback: an unexpected status string must not
                // crash the whole list render.
                const statusStyle = statusConfig[connection.status] ?? statusConfig.active;
                const locked = isLockedPartnerWide?.(connection) ?? false;
                const lockedReason = t('longTail.psa.PsaConnectionList.partnerWideLocked');
                return (
                  <tr key={connection.id} className="transition hover:bg-muted/40">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        <ProviderIcon provider={connection.provider} />
                        <span className="text-sm font-medium">{providerMeta[connection.provider].label}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-sm font-medium">
                      <div className="flex items-center gap-2">
                        <span>{connection.name}</span>
                        {connection.ownerScope === 'partner' && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                            title={t('longTail.psa.PsaConnectionList.partnerWideTitle')}
                            data-testid="partner-wide-badge"
                          >
                            <Layers className="h-3 w-3" />
                            {t('longTail.psa.PsaConnectionList.allOrgs')}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${statusStyle.className}`}>
                        {t(/* i18n-dynamic */ statusStyle.labelKey)}
                      </span>
                    </td>
                    {hasActions && <td className="px-4 py-3 text-right">
                      {/* Partner-wide rows a restricted user cannot mutate:
                          disable rather than let them click into a 403 toast.
                          The server gate is authoritative either way. */}
                      <div className="flex justify-end gap-2">
                        {onImportCompanies && isOrgImportCapableProvider(connection.provider) && (
                          <button
                            type="button"
                            onClick={() => onImportCompanies(connection)}
                            disabled={locked}
                            title={locked ? lockedReason : undefined}
                            className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                            data-testid="psa-connection-import-companies"
                          >
                            {t('longTail.psa.PsaConnectionList.actions.importCompanies')}
                          </button>
                        )}
                        {onEdit && <button
                          type="button"
                          onClick={() => onEdit(connection)}
                          disabled={locked}
                          title={locked ? lockedReason : undefined}
                          className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                          data-testid="psa-connection-edit"
                        >
                          {t('common:actions.edit')}
                        </button>}
                        {onToggleStatus && <button
                          type="button"
                          onClick={() => onToggleStatus(
                            connection,
                            connection.status === 'active' ? 'paused' : 'active'
                          )}
                          disabled={locked}
                          title={locked ? lockedReason : undefined}
                          className="rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                          data-testid="psa-connection-toggle"
                        >
                          {connection.status === 'active' ? t('longTail.psa.PsaConnectionList.actions.pause') : t('longTail.psa.PsaConnectionList.actions.resume')}
                        </button>}
                        {onDelete && <button
                          type="button"
                          onClick={() => onDelete(connection)}
                          disabled={locked}
                          title={locked ? lockedReason : undefined}
                          className="rounded-md border border-destructive/40 px-3 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
                          data-testid="psa-connection-delete"
                        >
                          {t('common:actions.delete')}
                        </button>}
                      </div>
                    </td>}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export { providerMeta };
