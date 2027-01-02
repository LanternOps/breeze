import { useMemo } from 'react';
import { Loader2, Server } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { EntityLink } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter/FilterBar';
import { ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
import { MissingValue } from '../shared/states/MissingValue';
import {
  backupKeyOf, instanceFilterFields, instanceFilterSupports, instanceQuickFilters, instanceStatusLabels, instanceStatusOf, matchesInstance, nameOfDevice,
  type InstanceStatus, type MssqlInstance,
} from './mssqlInstances';
import '../../lib/i18n';

const STATUS_CLASS: Record<InstanceStatus, string> = {
  online: 'text-success-ink bg-success/10',
  offline: 'text-destructive-ink bg-destructive/10',
  unknown: 'text-muted-foreground bg-muted',
};
const COLUMN_IDS = ['instance', 'version', 'edition', 'port', 'status', 'databases'];

/** The instances of the organization. The databases of one open in a drawer (`MssqlInstanceDrawer`). */
export default function MssqlInstanceList({ instances, backingUp, discovering, onOpen, onDiscover }: {
  instances: MssqlInstance[];
  /** The databases (`backupKeyOf`) whose Backup Now runs. */
  backingUp: ReadonlySet<string>;
  /** One discovery runs at a time, for whichever device. */
  discovering: boolean;
  onOpen: (instanceId: string) => void;
  onDiscover: (deviceId: string) => void;
}) {
  const { t } = useTranslation(['backup', 'common']);
  const supports = useMemo(() => instanceFilterSupports(t('mssqlDashboard.filterNotHere')), [t]);
  const fields = useMemo(() => instanceFilterFields(t), [t]);
  const quickFilters = useMemo(() => instanceQuickFilters(t), [t]);

  const columns = useMemo<ListColumn<MssqlInstance>[]>(() => {
    const statuses = instanceStatusLabels(t);
    return [
      {
        id: 'instance', label: t('mssqlDashboard.instance'), sortKey: 'instance', locked: true, card: 'title',
        exportValue: (instance) => `${instance.instanceName} ${nameOfDevice(instance, t)}`,
        cell: (instance) => (
          <>
            <div className="flex items-center gap-2 font-medium">
              <Server className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="break-all" data-testid="mssql-instance-name">{instance.instanceName}</span>
            </div>
            {/* A long name is cut, so that the number of databases stays in view beside the action column. */}
            <div className="pl-6 text-xs font-normal sm:max-w-56 2xl:max-w-none">
              <EntityLink kind="device" id={instance.deviceId} name={nameOfDevice(instance, t)} />
            </div>
          </>
        ),
      },
      {
        id: 'version', label: t('mssqlDashboard.version'), sortKey: 'version',
        exportValue: (instance) => instance.version || null, cell: (instance) => instance.version || <MissingValue reason="notReported" />,
      },
      {
        id: 'edition', label: t('mssqlDashboard.edition'), sortKey: 'edition',
        exportValue: (instance) => instance.edition || null, cell: (instance) => instance.edition || <MissingValue reason="notReported" />,
      },
      {
        id: 'port', label: t('mssqlDashboard.port'), sortKey: 'port',
        exportValue: (instance) => instance.port || null, cell: (instance) => instance.port || <MissingValue reason="unknown" />,
      },
      {
        id: 'status', label: t('mssqlDashboard.status'), sortKey: 'status',
        exportValue: (instance) => statuses[instanceStatusOf(instance)],
        cell: (instance) => {
          const status = instanceStatusOf(instance);
          return (
            <span className={cn('inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium', STATUS_CLASS[status])}>
              {statuses[status]}
            </span>
          );
        },
      },
      {
        id: 'databases', label: t('mssqlDashboard.databases'), sortKey: 'databases',
        exportValue: (instance) => instance.databases.length,
        cell: (instance) => {
          const running = instance.databases.filter((db) => backingUp.has(backupKeyOf(instance.id, db.name))).map((db) => db.name);
          return (
            <>
              {formatNumber(instance.databases.length)}
              {running.length > 0 && (
                <p className="mt-1 flex items-center gap-1 text-xs text-primary-ink">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
                  {t('mssqlDashboard.backupRunningOf', { databases: running.join(', ') })}
                </p>
              )}
            </>
          );
        },
      },
    ];
  }, [t, backingUp]);

  const actions = useMemo<ObjectAction<MssqlInstance, unknown>[]>(() => [
    {
      id: 'databases', label: t('mssqlDashboard.databases'), surfaces: ['row'], primary: true,
      accessibleName: (instance) => t('mssqlDashboard.showDatabases', { name: instance.instanceName }),
      appliesTo: () => true,
      run: async (targets) => {
        if (targets.mode === 'ids' && targets.ids[0]) onOpen(targets.ids[0]);
      },
    },
    {
      id: 'discover', label: t('mssqlDashboard.discover'), permission: 'devices:execute', surfaces: ['row'],
      appliesTo: () => (discovering ? { reason: t('mssqlDashboard.discoveryRunning') } : true),
      run: async (targets) => {
        const instance = targets.mode === 'ids' ? instances.find(({ id }) => id === targets.ids[0]) : undefined;
        if (instance) onDiscover(instance.deviceId);
      },
    },
  ], [t, discovering, instances, onOpen, onDiscover]);

  return (
    <ObjectList<MssqlInstance, unknown>
      listId="backup-mssql-instances"
      label={t('mssqlDashboard.sqlServerBackup')}
      object={t('mssqlDashboard.partInstances')}
      columns={columns}
      defaultColumns={COLUMN_IDS}
      source={{ kind: 'static', rows: instances, matches: matchesInstance, supports }}
      getRowId={(instance) => instance.id}
      getRowLabel={(instance) => instance.instanceName}
      rowSelection={false}
      actions={actions}
      toolbar={(api) => (
        <FilterBar
          state={api}
          fields={fields}
          quickFilters={quickFilters}
          supports={supports}
          search={{ scope: t('mssqlDashboard.searchByInstanceNameVersionOrEdition'), wait: false }}
          testId="mssql-instance-filter"
        />
      )}
      testId="mssql-instances"
    />
  );
}
