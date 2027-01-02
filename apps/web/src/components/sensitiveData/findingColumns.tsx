import { useTranslation } from 'react-i18next';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatPercent } from '@/lib/i18n/format';
import type { DeviceFacts } from '../incidents/useDeviceNames';
import type { ConnectTarget } from '../remote/useDeviceConnect';
import { RowDevice } from '../security/RowDevice';
import { RowOrganization } from '../security/RowOrganization';
import type { ListColumn } from '../shared/list/types';
import { MissingValue } from '../shared/states';
import { DATA_TYPE_COLORS, RISK_COLORS, STATUS_COLORS } from './constants';
import type { useSensitiveDataLabels } from './useSensitiveDataLabels';

export type Finding = {
  id: string;
  orgId?: string;
  deviceId: string;
  deviceName: string;
  filePath: string;
  dataType: string;
  patternId: string;
  risk: string;
  confidence: number;
  status: string;
  lastSeenAt: string | null;
  createdAt: string | null;
};

const BADGE = 'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium';

interface FindingColumnsProps {
  labels: ReturnType<typeof useSensitiveDataLabels>;
  showOrg: boolean;
  factsOf: (deviceId: string) => DeviceFacts | null | undefined;
  onConnect: (target: ConnectTarget) => void;
}

/** None can be sorted: `GET /sensitive-data/report` has one order, the last seen first. */
export function useFindingColumns({ labels, showOrg, factsOf, onConnect }: FindingColumnsProps): ListColumn<Finding>[] {
  const { t } = useTranslation('security');
  const { riskLabel, findingStatusLabel, dataTypeLabel } = labels;
  return [
    {
      id: 'filePath', label: t('sensitiveDataFindingsTab.table.filePath'), locked: true, card: 'title',
      cell: (f) => (
        <span className="font-mono text-xs max-sm:break-all sm:block sm:max-w-64 sm:truncate" title={f.filePath}>{f.filePath}</span>
      ),
    },
    {
      id: 'type', label: t('sensitiveDataFindingsTab.table.type'),
      cell: (f) => <span className={`${BADGE} ${DATA_TYPE_COLORS[f.dataType] ?? ''}`}>{dataTypeLabel(f.dataType)}</span>,
    },
    {
      id: 'pattern', label: t('sensitiveDataFindingsTab.table.pattern'),
      cell: (f) => <span className="text-xs text-muted-foreground max-sm:break-all">{f.patternId}</span>,
    },
    {
      id: 'risk', label: t('sensitiveDataFindingsTab.table.risk'),
      cell: (f) => <span className={`${BADGE} ${RISK_COLORS[f.risk] ?? ''}`}>{riskLabel(f.risk)}</span>,
    },
    {
      id: 'confidence', label: t('sensitiveDataFindingsTab.table.confidence'),
      cell: (f) => <span className="text-xs">{formatPercent(f.confidence, { maximumFractionDigits: 0 })}</span>,
    },
    {
      id: 'status', label: t('sensitiveDataFindingsTab.table.status'),
      cell: (f) => <span className={`${BADGE} ${STATUS_COLORS[f.status] ?? ''}`}>{findingStatusLabel(f.status)}</span>,
    },
    ...(showOrg
      ? [{ id: 'organization', label: t('common:labels.organization'), cell: (f: Finding) => <span className="text-xs"><RowOrganization orgId={f.orgId} /></span> }]
      : []),
    {
      id: 'device', label: t('sensitiveDataFindingsTab.table.device'),
      cell: (f) => {
        const facts = factsOf(f.deviceId);
        // The search takes the display name and the hostname, so the row shows both once they are known.
        return <div className="text-xs"><RowDevice deviceId={f.deviceId} name={facts?.name ?? (f.deviceName || f.deviceId.slice(0, 8))} facts={facts} onConnect={onConnect} /></div>;
      },
    },
    {
      id: 'lastSeen', label: t('sensitiveDataFindingsTab.table.lastSeen'),
      cell: (f) => <span className="text-xs text-muted-foreground">{f.lastSeenAt ? formatDate(f.lastSeenAt) : <MissingValue reason="unknown" />}</span>,
    },
  ];
}
