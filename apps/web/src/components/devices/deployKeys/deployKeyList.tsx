import type { TFunction } from 'i18next';
import { formatDate, formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { deployKeyState, type DeployKeyRow, type DeployKeyState } from '../../../lib/deployKeyResource';
import { StatusPill } from '../../billing/shared/StatusPill';
import { ENTITY_LINK_CLASS } from '../../shared/EntityLink';
import HashLink from '../../shared/HashLink';
import type { ListColumn, ListQueryState } from '../../shared/list';
import { PARKED_KEY_NAME_HASH } from './deployKeyHash';

const STATE_ROLE: Record<DeployKeyState, 'success' | 'warning' | 'neutral'> = {
  active: 'success',
  expired: 'warning',
  revoked: 'neutral',
};

export const DEFAULT_DEPLOY_KEY_COLUMNS = ['name', 'imageLabel', 'status', 'expires', 'uses', 'parked', 'lastUsed', 'sources'];

/** The search of the key list: the name and the image label. */
export function matchesDeployKey(key: DeployKeyRow, { search }: ListQueryState): boolean {
  const needle = search.trim().toLowerCase();
  return needle === '' || key.name.toLowerCase().includes(needle) || key.imageLabel.toLowerCase().includes(needle);
}

/** `canListParked`: whether the Devices tab can show exactly the devices waiting under this key. */
export function deployKeyColumns(t: TFunction, { canListParked }: { canListParked(key: DeployKeyRow): boolean }): ListColumn<DeployKeyRow>[] {
  const stateLabel = (key: DeployKeyRow) => {
    const state = deployKeyState(key);
    if (state === 'active') return t('devices:deployKeys.state.active');
    return state === 'expired' ? t('devices:deployKeys.state.expired') : t('devices:deployKeys.state.revoked');
  };
  const sources = (key: DeployKeyRow) => (key.sourceCidrs ?? []).join(', ');
  return [
    {
      id: 'name',
      label: t('devices:deployKeys.columns.name'),
      locked: true,
      card: 'title',
      sortKey: 'name',
      exportValue: (key) => key.name,
      cell: (key) => (
        <span className="break-words font-medium">
          {key.name}
          {key.rotatedFromId && (
            <span className="block text-xs font-normal text-muted-foreground">{t('devices:deployKeys.rotatedSuccessor')}</span>
          )}
        </span>
      ),
    },
    {
      id: 'imageLabel',
      label: t('devices:deployKeys.columns.imageLabel'),
      sortKey: 'imageLabel',
      exportValue: (key) => key.imageLabel,
      cell: (key) => <span className="break-words">{key.imageLabel}</span>,
    },
    {
      id: 'status',
      label: t('devices:deployKeys.columns.status'),
      sortKey: 'status',
      exportValue: stateLabel,
      cell: (key) => <StatusPill role={STATE_ROLE[deployKeyState(key)]} label={stateLabel(key)} testId={`deploy-key-state-${key.id}`} />,
    },
    {
      id: 'expires',
      label: t('devices:deployKeys.columns.expires'),
      sortKey: 'expires',
      exportValue: (key) => key.expiresAt,
      cell: (key) => formatDate(key.expiresAt),
    },
    {
      id: 'uses',
      label: t('devices:deployKeys.columns.uses'),
      align: 'right',
      sortKey: 'uses',
      exportValue: (key) => key.usageCount,
      cell: (key) => (
        <span className="tabular-nums" data-testid={`deploy-key-uses-${key.id}`}>{`${formatNumber(key.usageCount)} / ${formatNumber(key.maxUsage)}`}</span>
      ),
    },
    {
      id: 'parked',
      label: t('devices:deployKeys.columns.parked'),
      align: 'right',
      sortKey: 'parked',
      exportValue: (key) => key.parkedCount,
      cell: (key) => (
        <span className="tabular-nums" data-testid={`deploy-key-parked-${key.id}`}>
          {canListParked(key) ? (
            <HashLink
              hash={`${PARKED_KEY_NAME_HASH}=${encodeURIComponent(key.name)}`}
              className={ENTITY_LINK_CLASS}
              aria-label={t('devices:deployKeys.showParked', { count: key.parkedCount, name: key.name })}
            >
              {formatNumber(key.parkedCount)}
            </HashLink>
          ) : formatNumber(key.parkedCount)}
          {` / ${formatNumber(key.maxParked)}`}
        </span>
      ),
    },
    {
      id: 'lastUsed',
      label: t('devices:deployKeys.columns.lastUsed'),
      sortKey: 'lastUsed',
      exportValue: (key) => key.lastUsedAt,
      cell: (key) => (key.lastUsedAt ? (
        <span>
          {formatDateTime(key.lastUsedAt)}
          {key.lastUsedIp && <span className="block font-mono text-xs text-muted-foreground">{key.lastUsedIp}</span>}
        </span>
      ) : t('devices:deployKeys.neverUsed')),
    },
    {
      id: 'sources',
      label: t('devices:deployKeys.columns.sources'),
      sortKey: 'sources',
      exportValue: (key) => sources(key) || null,
      cell: (key) => (sources(key) ? (
        <span className="break-words font-mono text-xs">{sources(key)}</span>
      ) : <span className="text-xs text-muted-foreground">{t('devices:deployKeys.anySource')}</span>),
    },
  ];
}
