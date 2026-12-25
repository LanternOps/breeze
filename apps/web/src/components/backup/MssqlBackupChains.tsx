import { Database } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { MssqlBackupChain, MssqlBackupChainsAnswer, MssqlBackupChainSnapshot } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { EntityLink } from '../shared/EntityLink';
import { formatBytes, formatTime } from './backupDashboardHelpers';
import '../../lib/i18n';

/** One entry of the answer, of which any part can be missing or damaged. */
type Loose<T> = { [K in keyof T]?: unknown };

/** What GET /backup/mssql/chains answered. */
export type MssqlChainsRead = { chains: unknown[]; snapshotsPerChain: number | null };

/** Null when the answer holds no list, which is not the same as an empty list. */
export function readMssqlChains(payload: unknown): MssqlChainsRead | null {
  const answer = fieldsOf<MssqlBackupChainsAnswer>(payload);
  if (!Array.isArray(answer.data)) return null;
  const limit = answer.snapshotsPerChain;
  return { chains: answer.data, snapshotsPerChain: typeof limit === 'number' ? limit : null };
}

function fieldsOf<T>(value: unknown): Loose<T> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Loose<T> : {};
}

const textOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
const timeOf = (value: unknown): string | null => {
  const time = textOf(value);
  return time && !Number.isNaN(Date.parse(time)) ? time : null;
};

const HEALTH: Record<string, { key: string; className: string }> = {
  // Not green: it says that no break was recorded, not that the chain can be restored.
  active: { key: 'mssqlDashboard.chains.health.active', className: 'bg-muted text-foreground' },
  broken: { key: 'mssqlDashboard.chains.health.broken', className: 'bg-destructive/10 text-destructive-ink' },
};

const CONTINUITY: Record<string, string> = {
  missing_full_backup: 'mssqlDashboard.chains.continuity.missing_full_backup',
  database_backup_lsn_mismatch: 'mssqlDashboard.chains.continuity.database_backup_lsn_mismatch',
};

/** The names that the SQL Server backup profile uses for the same codes. */
const BACKUP_TYPES: Record<string, string> = {
  full: 'profiles.sqlFull',
  differential: 'profiles.sqlDifferential',
  log: 'profiles.sqlLog',
};

const known = <T,>(map: Record<string, T>, code: string): T | undefined =>
  (Object.hasOwn(map, code) ? map[code] : undefined);

/** A stored code in words; one that the page does not know is shown as it is. */
function CodeText({ code, words, className }: { code: string; words: Record<string, string>; className?: string }) {
  const { t } = useTranslation('backup');
  const key = known(words, code);
  return (
    <span data-code={code} title={code} className={className}>
      {key ? t(/* i18n-dynamic */ key) : code}
    </span>
  );
}

const PILL = 'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium';

function Backup({ entry }: { entry: unknown }) {
  const { t } = useTranslation('backup');
  const snapshot = fieldsOf<MssqlBackupChainSnapshot>(entry);
  const type = textOf(snapshot.type);
  const time = timeOf(snapshot.timestamp);
  return (
    <li className="rounded-md border bg-background px-3 py-1.5 text-xs">
      {type ? <CodeText code={type} words={BACKUP_TYPES} className="mr-2 font-medium" /> : null}
      <span className="text-muted-foreground">{time ? formatTime(time) : t('mssqlDashboard.chains.notKnown')}</span>
      {typeof snapshot.sizeBytes === 'number' && (
        <span className="ml-2 text-muted-foreground">{formatBytes(snapshot.sizeBytes)}</span>
      )}
    </li>
  );
}

function Chain({ entry, snapshotsPerChain }: { entry: unknown; snapshotsPerChain: number | null }) {
  const { t } = useTranslation('backup');
  const chain = fieldsOf<MssqlBackupChain>(entry);
  const instance = textOf(chain.instance);
  const deviceId = textOf(chain.deviceId);
  const health = textOf(chain.health);
  const continuity = textOf(chain.continuity);
  const lastBackupAt = timeOf(chain.lastBackupAt);
  const lastBackupType = textOf(chain.lastBackupType);
  const lastFullBackupAt = timeOf(chain.lastFullBackupAt);
  const notKnown = t('mssqlDashboard.chains.notKnown');
  const activeButBroken = health === 'broken' && chain.isActive === true;
  // Without a full backup there is none to keep.
  const keepsFull = activeButBroken && lastFullBackupAt !== null;
  const healthStyle = health ? known(HEALTH, health) : undefined;
  return (
    <li data-testid="mssql-chain" className="rounded-md border bg-muted/20 p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="inline-flex items-center gap-2 font-medium text-foreground">
          <Database className="h-4 w-4 text-primary" aria-hidden="true" />
          {textOf(chain.database) ?? t('mssqlDashboard.chains.unknownDatabase')}
        </span>
        {instance && <span className="text-muted-foreground">{instance}</span>}
        {deviceId && (
          <EntityLink
            kind="device"
            id={deviceId}
            name={textOf(chain.deviceName) ?? t('bareMetalRecovery.subject.unnamedDevice', { id: deviceId.slice(0, 8) })}
            tone="muted"
          />
        )}
        {health && (
          <span
            data-code={health}
            title={health}
            className={cn(PILL, healthStyle?.className ?? 'bg-muted text-muted-foreground')}
          >
            {healthStyle ? t(/* i18n-dynamic */ healthStyle.key) : health}
          </span>
        )}
        {/* Beside "Broken", "Active" would read as a contradiction; the lines below say what it means. */}
        {typeof chain.isActive === 'boolean' && !activeButBroken && (
          <span className={cn(PILL, 'bg-muted text-muted-foreground')}>
            {chain.isActive ? t('mssqlDashboard.chains.inUse') : t('mssqlDashboard.chains.notInUse')}
          </span>
        )}
      </div>
      {continuity && continuity !== 'ok' && (
        <p className="mt-2 text-sm text-muted-foreground">
          <CodeText code={continuity} words={CONTINUITY} />
        </p>
      )}
      {keepsFull && (
        <p className="mt-1 text-sm text-muted-foreground">{t('mssqlDashboard.chains.fullBackupKept')}</p>
      )}
      <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs">
        <div data-testid="mssql-chain-last" className="flex gap-2">
          <dt className="text-muted-foreground">{t('mssqlDashboard.chains.lastBackup')}</dt>
          <dd>
            {lastBackupAt ? formatTime(lastBackupAt) : notKnown}
            {lastBackupType && <CodeText code={lastBackupType} words={BACKUP_TYPES} className="ml-2" />}
          </dd>
        </div>
        <div data-testid="mssql-chain-last-full" className="flex gap-2">
          <dt className="text-muted-foreground">{t('mssqlDashboard.chains.lastFullBackup')}</dt>
          <dd>
            {lastFullBackupAt
              ? formatTime(lastFullBackupAt)
              : chain.fullSnapshotId === null ? t('mssqlDashboard.chains.noFullBackup') : notKnown}
          </dd>
        </div>
      </dl>
      {/* Without a list the stored data does not say which backups belong to the chain, so the page says nothing. */}
      {Array.isArray(chain.snapshots) && (chain.snapshots.length === 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">{t('mssqlDashboard.chains.noBackups')}</p>
      ) : (
        <>
          <p className="mt-3 text-xs text-muted-foreground">
            {snapshotsPerChain === null
              ? t('mssqlDashboard.chains.latestBackups')
              : t('mssqlDashboard.chains.latestBackupsLimit', { limit: snapshotsPerChain })}
          </p>
          <ul className="mt-2 flex flex-wrap gap-2">
            {chain.snapshots.map((snapshot, index) => (
              <Backup key={textOf(fieldsOf<MssqlBackupChainSnapshot>(snapshot).id) ?? index} entry={snapshot} />
            ))}
          </ul>
        </>
      ))}
    </li>
  );
}

/**
 * The backup chains in the order of the server: broken ones first. It draws
 * whatever part of a chain is there, so one damaged row never costs the tab.
 */
export default function MssqlBackupChains({ read }: { read: MssqlChainsRead }) {
  const { t } = useTranslation('backup');
  const explainActive = read.chains.some((chain) => fieldsOf<MssqlBackupChain>(chain).health === 'active');
  return (
    <div className="rounded-lg border bg-card p-5 text-left shadow-xs">
      <h3 className="font-semibold">{t('mssqlDashboard.backupChains')}</h3>
      {explainActive && (
        <p data-testid="mssql-chains-meaning" className="mt-1 text-sm text-muted-foreground">
          {t('mssqlDashboard.chains.activeMeaning')}
        </p>
      )}
      {read.chains.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">{t('mssqlDashboard.chains.noneYet')}</p>
      ) : (
        <ul className="mt-4 space-y-4">
          {read.chains.map((chain, index) => (
            <Chain
              key={textOf(fieldsOf<MssqlBackupChain>(chain).id) ?? index}
              entry={chain}
              snapshotsPerChain={read.snapshotsPerChain}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
