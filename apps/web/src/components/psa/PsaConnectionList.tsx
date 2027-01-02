import { useMemo } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Layers } from 'lucide-react';
import { alertTicketingSchemaFor, isOrgImportCapableProvider, psaProviderIdSchema, type FilterFieldDefinition, type PsaProviderId } from '@breeze/shared';
import { formatNumber } from '@/lib/i18n/format';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { CHIP_TONE } from '../shared/chipTones';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { EmptyState } from '../shared/states';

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
  /** How many there are, when the page was sent fewer. */
  total?: number;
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

export const providerMeta: Record<PsaProvider, { label: string; className: string }> = {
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

const STATUSES = ['active', 'paused', 'error'] as const satisfies readonly PsaConnectionStatus[];
const STATUS_VALUES = { status: STATUSES };
const STATUS_TONE: Record<PsaConnectionStatus, string> = {
  active: CHIP_TONE.success,
  paused: CHIP_TONE.neutral,
  error: CHIP_TONE.danger,
};
const statusLabels = (t: TFunction): Record<PsaConnectionStatus, string> => ({
  active: t('common:states.active'),
  paused: t('common:longTail.psa.PsaConnectionList.status.paused'),
  error: t('common:states.error'),
});

/** A provider this page does not know yet keeps its own word. */
export const providerLabel = (provider: string): string => providerMeta[provider as PsaProvider]?.label ?? provider;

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
    <span aria-hidden="true" className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${meta?.className ?? 'bg-muted'}`}>
      {icon}
    </span>
  );
};

const DEFAULT_COLUMNS = ['provider', 'connection', 'status'];

function matchesConnection(connection: PsaConnection, { filter, search }: ListQueryState): boolean {
  const status = valueOfField(filter, 'status');
  if (status !== null && connection.status !== status) return false;
  const needle = search.trim().toLowerCase();
  return needle === ''
    || connection.name.toLowerCase().includes(needle)
    || providerLabel(connection.provider).toLowerCase().includes(needle);
}

export function psaConnectionFilterFields(t: TFunction): FilterFieldDefinition[] {
  return [{
    key: 'status', label: t('common:labels.status'), category: 'psaConnection', categoryLabel: t('longTail.psa.PsaConnectionList.title'),
    type: 'enum', operators: ['equals'], enumValues: [...STATUSES], enumLabels: statusLabels(t),
  }];
}

export default function PsaConnectionList({
  connections,
  total = connections.length,
  onEdit,
  onToggleStatus,
  onDelete,
  onImportCompanies,
  isLockedPartnerWide
}: PsaConnectionListProps) {
  const { t } = useTranslation('common');
  // The server sent the first page only: an order of these would look like one of all.
  const cut = total > connections.length;

  const columns = useMemo<ListColumn<PsaConnection>[]>(() => {
    const labels = statusLabels(t);
    const statusLabel = (connection: PsaConnection) => labels[connection.status] ?? connection.status;
    const all: ListColumn<PsaConnection>[] = [
      {
        id: 'provider',
        label: t('longTail.psa.PsaConnectionList.headers.provider'),
        sortKey: 'provider',
        exportValue: (connection) => providerLabel(connection.provider),
        cell: (connection) => (
          <span className="flex items-center gap-3">
            <ProviderIcon provider={connection.provider} />
            <span className="font-medium">{providerLabel(connection.provider)}</span>
          </span>
        ),
      },
      {
        id: 'connection',
        label: t('longTail.psa.PsaConnectionList.headers.connection'),
        locked: true,
        card: 'title',
        sortKey: 'connection',
        exportValue: (connection) => connection.name,
        cell: (connection) => (
          <span className="flex flex-wrap items-center gap-2 font-medium">
            <span className="break-words">{connection.name}</span>
            {connection.ownerScope === 'partner' && (
              <span
                className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${CHIP_TONE.info}`}
                title={t('longTail.psa.PsaConnectionList.partnerWideTitle')}
                data-testid="partner-wide-badge"
              >
                <Layers className="h-3 w-3" aria-hidden="true" />
                {t('longTail.psa.PsaConnectionList.allOrgs')}
              </span>
            )}
          </span>
        ),
      },
      {
        id: 'status',
        label: t('common:labels.status'),
        sortKey: 'status',
        exportValue: statusLabel,
        cell: (connection) => (
          <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium ${STATUS_TONE[connection.status] ?? CHIP_TONE.neutral}`}>
            {statusLabel(connection)}
          </span>
        ),
      },
    ];
    if (!cut) return all;
    const sortDisabledReason = t('longTail.psa.PsaConnectionList.sortCut');
    return all.map(({ sortKey: _sortKey, ...column }) => ({ ...column, sortDisabledReason }));
  }, [t, cut]);

  // An action is offered when the page hands it down: the page knows who may do what.
  const actions: ObjectAction<PsaConnection, never>[] = [];
  const offer = (
    action: Pick<ObjectAction<PsaConnection, never>, 'id' | 'label' | 'rowLabel' | 'primary' | 'visibleFor' | 'confirm'>,
    act: ((connection: PsaConnection) => unknown) | undefined,
  ) => {
    if (!act) return;
    actions.push({
      ...action,
      surfaces: ['row'],
      // Shown but off, instead of letting the click land on the server's 403.
      appliesTo: (connection) => (isLockedPartnerWide?.(connection) ? { reason: t('longTail.psa.PsaConnectionList.partnerWideLocked') } : true),
      run: async (targets) => {
        const connection = targets.mode === 'ids' ? connections.find(({ id }) => id === targets.ids[0]) : undefined;
        if (connection) await act(connection);
      },
    });
  };
  offer({ id: 'edit', label: t('common:actions.edit'), primary: true }, onEdit);
  offer({
    id: 'import-companies',
    label: t('longTail.psa.PsaConnectionList.actions.importCompanies'),
    visibleFor: ({ provider }) => isOrgImportCapableProvider(provider),
  }, onImportCompanies);
  offer({
    id: 'toggle',
    label: t('longTail.psa.PsaConnectionList.actions.pause'),
    rowLabel: ({ status }) => (status === 'active'
      ? t('longTail.psa.PsaConnectionList.actions.pause')
      : t('longTail.psa.PsaConnectionList.actions.resume')),
  }, onToggleStatus && ((connection) => onToggleStatus(connection, connection.status === 'active' ? 'paused' : 'active')));
  offer({ id: 'delete', label: t('common:actions.delete'), confirm: 'destructive' }, onDelete);

  const supports = useMemo(() => oneValuePerField(STATUS_VALUES, t('longTail.psa.PsaConnectionList.filterNotHere')), [t]);
  const fields = useMemo(() => psaConnectionFilterFields(t), [t]);
  const source: ListSource<PsaConnection, never> = { kind: 'static', rows: connections, supports, matches: matchesConnection };

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <h2 className="text-lg font-semibold">{t('longTail.psa.PsaConnectionList.title')}</h2>
      {connections.length > 0 && (
        <p className="mt-2 text-sm text-muted-foreground" data-testid="psa-pause-help">
          {connections.some(createsAlertTickets)
            ? t('longTail.psa.PsaConnectionList.pauseHelp')
            : t('longTail.psa.PsaConnectionList.pauseHelpNoTickets')}
        </p>
      )}
      {cut && (
        <p className="mt-2 text-sm text-warning-ink" data-testid="psa-connections-cut">
          {t('longTail.psa.PsaConnectionList.cut', { shown: formatNumber(connections.length), total: formatNumber(total) })}
        </p>
      )}
      <div className="mt-4">
        <ObjectList<PsaConnection, never>
          listId="psa-connections"
          hashPrefix="connections"
          label={t('longTail.psa.PsaConnectionList.title')}
          object={t('longTail.psa.PsaConnectionList.object')}
          columns={columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={source}
          // An order saved or linked earlier does not apply to a part of the connections.
          sortAllowed={() => !cut}
          getRowId={(connection) => connection.id}
          getRowLabel={(connection) => connection.name}
          rowSelection={false}
          actions={actions}
          toolbar={(list) => (
            <FilterBar
              state={list}
              fields={fields}
              supports={supports}
              advanced={false}
              search={{ scope: t('longTail.psa.PsaConnectionList.searchPlaceholder'), wait: false }}
              testId="psa-connections-filter"
            />
          )}
          states={{
            empty: (
              <EmptyState
                title={t('longTail.psa.PsaConnectionList.empty.title')}
                description={t('longTail.psa.PsaConnectionList.empty.noConnections')}
                testId="psa-connections-empty"
              />
            ),
          }}
          testId="psa-connections"
        />
      </div>
    </div>
  );
}
