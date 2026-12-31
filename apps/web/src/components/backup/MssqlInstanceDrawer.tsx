import { useMemo, type ReactNode } from 'react';
import { Database, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { Drawer } from '../shared/Drawer';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink } from '../shared/EntityLink';
import { ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
import { MissingValue } from '../shared/states/MissingValue';
import { backupKeyOf, nameOfDevice, type MssqlDatabase, type MssqlInstance } from './mssqlInstances';
import '../../lib/i18n';

/** The keys of the database list in the address; the instances have none of their own. */
export const DATABASE_HASH_PREFIX = 'db';

const COLUMN_IDS = ['database', 'recoveryModel', 'size', 'tde'];

/** The databases of one instance, each with Backup Now. */
export default function MssqlInstanceDrawer({ instance, backingUp, results, onBackup, onClose }: {
  instance: MssqlInstance | undefined;
  backingUp: ReadonlySet<string>;
  /** How the last backups of this instance ended: the page that says it too lies behind. */
  results: ReactNode;
  onBackup: (instance: MssqlInstance, database: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation(['backup', 'common']);
  const columns = useMemo<ListColumn<MssqlDatabase>[]>(() => {
    const tde = (db: MssqlDatabase) => (db.tdeEnabled ? t('mssqlDashboard.enabled') : t('mssqlDashboard.off'));
    return [
      {
        id: 'database', label: t('mssqlDashboard.database'), sortKey: 'database', locked: true, card: 'title',
        exportValue: (db) => db.name,
        cell: (db) => (
          <span className="flex items-center gap-2 font-medium">
            <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="break-all">{db.name}</span>
          </span>
        ),
      },
      {
        id: 'recoveryModel', label: t('mssqlDashboard.recoveryModel'), sortKey: 'recoveryModel',
        exportValue: (db) => db.recoveryModel || null,
        cell: (db) => (db.recoveryModel ? <span className="capitalize">{db.recoveryModel}</span> : <MissingValue reason="notReported" />),
      },
      {
        id: 'size', label: t('mssqlDashboard.size'), sortKey: 'size', align: 'right',
        exportValue: (db) => db.sizeMb ?? null,
        cell: (db) => (db.sizeMb != null ? `${formatNumber(db.sizeMb)} MB` : <MissingValue reason="notReported" />),
      },
      {
        id: 'tde', label: t('mssqlDashboard.tde'), sortKey: 'tde', exportValue: tde,
        cell: (db) => (db.tdeEnabled ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success-ink">
            <ShieldCheck className="h-3 w-3" aria-hidden="true" />
            {tde(db)}
          </span>
        ) : <span className="text-xs text-muted-foreground">{tde(db)}</span>),
      },
    ];
  }, [t]);

  const actions: ObjectAction<MssqlDatabase, unknown>[] = [{
    id: 'backup', label: t('mssqlDashboard.backupNow'), permission: 'devices:execute', surfaces: ['row'], primary: true,
    accessibleName: (db) => t('mssqlDashboard.backupNowOf', { database: db.name }),
    appliesTo: (db) => (instance && backingUp.has(backupKeyOf(instance.id, db.name)) ? { reason: t('mssqlDashboard.backupRunning') } : true),
    run: async (targets) => {
      if (instance && targets.mode === 'ids' && targets.ids[0]) await onBackup(instance, targets.ids[0]);
    },
  }];

  return (
    <Drawer open={!!instance} onClose={onClose} title={instance?.instanceName ?? ''} width="max-w-2xl" dataTestId="mssql-instance-details">
      {instance && (
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <p className="text-sm"><EntityLink kind="device" id={instance.deviceId} name={nameOfDevice(instance, t)} /></p>
          {results}
          {instance.databases.length === 0 ? (
            <EmptyState size="sm" title={t('mssqlDashboard.noDatabases')} />
          ) : (
            <ObjectList<MssqlDatabase, unknown>
              key={instance.id}
              listId="backup-mssql-databases"
              hashPrefix={DATABASE_HASH_PREFIX}
              label={t('mssqlDashboard.databases')}
              object={t('mssqlDashboard.databases')}
              columns={columns}
              defaultColumns={COLUMN_IDS}
              source={{ kind: 'static', rows: instance.databases }}
              getRowId={(db) => db.name}
              rowSelection={false}
              actions={actions}
              testId="mssql-databases"
            />
          )}
        </div>
      )}
    </Drawer>
  );
}
