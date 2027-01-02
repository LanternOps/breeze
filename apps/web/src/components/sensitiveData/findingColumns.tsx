import { useTranslation } from 'react-i18next';
import { formatDate, formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import { formatPercent } from '@/lib/i18n/format';
import type { DeviceFacts } from '../incidents/useDeviceNames';
import type { ConnectTarget } from '../remote/useDeviceConnect';
import { RowDevice } from '../security/RowDevice';
import { RowOrganization } from '../security/RowOrganization';
import type { ListColumn } from '../shared/list/types';
import { MissingValue } from '../shared/states';
import { DATA_TYPE_COLORS, RISK_COLORS, STATUS_COLORS } from './constants';
import FindingPath from './FindingPath';
import { notQueuedOf, removalStateOf, type NotQueued } from './removalState';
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
  /** The last action asked for, and what became of it; each request and each answer of the device replaces it. */
  remediationAction?: string | null;
  remediationMetadata?: Record<string, unknown> | null;
};

/** The name of the device has the first line; its state, Connect and its menu stand under it, so the risk stays in view in the table. */
const NAME_ON_ITS_OWN_LINE = '[&>div]:flex-wrap [&>div]:gap-y-1 [&>div>:first-child]:basis-full max-sm:[&>div>:first-child]:max-w-full sm:w-52';
const BADGE = 'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium';

/** What was asked for on a finding, its state and since when. Nothing for a finding without a removal. */
export function RemovalLine({ finding, notQueued }: { finding: Finding; notQueued?: NotQueued }) {
  const { t } = useTranslation('security');
  const refused = notQueuedOf(finding, notQueued);
  const removal = removalStateOf(finding);
  if (!refused && !removal) return null;
  const action = t(/* i18n-dynamic */ `sensitiveDataFindingsTab.removal.action.${(refused ?? removal!).action}`);
  const failed = refused !== null || removal!.state === 'failed';
  return (
    <p
      data-testid={`sensitive-removal-${finding.id}`}
      title={!refused && removal!.at ? formatDateTime(removal!.at) : undefined}
      className={`mt-1 max-w-56 wrap-break-word text-xs ${failed ? 'text-destructive' : 'text-muted-foreground'}`}
    >
      {refused
        ? t('sensitiveDataFindingsTab.removal.notQueued', { action, reason: refused.reason })
        : t(/* i18n-dynamic */ `sensitiveDataFindingsTab.removal.${removal!.state}`, {
            action,
            when: formatRelativeTime(removal!.at),
            reason: removal!.timedOut ? t('sensitiveDataFindingsTab.removal.reason.timeout') : t('sensitiveDataFindingsTab.removal.reason.failed'),
          })}
    </p>
  );
}

interface FindingColumnsProps {
  labels: ReturnType<typeof useSensitiveDataLabels>;
  showOrg: boolean;
  factsOf: (deviceId: string) => DeviceFacts | null | undefined;
  onConnect: (target: ConnectTarget) => void;
  /** What could not be queued for a finding, by its id. */
  notQueued: Readonly<Record<string, NotQueued>>;
}

/** None can be sorted: `GET /sensitive-data/report` has one order, the last seen first. */
export function useFindingColumns({ labels, showOrg, factsOf, onConnect, notQueued }: FindingColumnsProps): ListColumn<Finding>[] {
  const { t } = useTranslation('security');
  const { riskLabel, findingStatusLabel, dataTypeLabel, patternLabel } = labels;
  return [
    {
      id: 'filePath', label: t('sensitiveDataFindingsTab.table.filePath'), locked: true, card: 'title',
      cell: (f) => <FindingPath path={f.filePath} />,
    },
    {
      id: 'device', label: t('sensitiveDataFindingsTab.table.device'), card: 'subtitle',
      cell: (f) => {
        const facts = factsOf(f.deviceId);
        // The search takes the display name and the hostname, so the row shows both once they are known.
        return (
          <div data-finding-device="" className={`text-xs ${NAME_ON_ITS_OWN_LINE}`}>
            <RowDevice deviceId={f.deviceId} name={facts?.name ?? (f.deviceName || f.deviceId.slice(0, 8))} facts={facts} onConnect={onConnect} />
          </div>
        );
      },
    },
    {
      id: 'type', label: t('sensitiveDataFindingsTab.table.type'),
      cell: (f) => <span className={`${BADGE} ${DATA_TYPE_COLORS[f.dataType] ?? ''}`}>{dataTypeLabel(f.dataType)}</span>,
    },
    {
      id: 'risk', label: t('sensitiveDataFindingsTab.table.risk'),
      cell: (f) => <span className={`${BADGE} ${RISK_COLORS[f.risk] ?? ''}`}>{riskLabel(f.risk)}</span>,
    },
    // Beside the risk: the columns after it can be out of view at 1280 px.
    {
      id: 'status', label: t('sensitiveDataFindingsTab.table.status'),
      cell: (f) => (
        <>
          <span className={`${BADGE} ${STATUS_COLORS[f.status] ?? ''}`}>{findingStatusLabel(f.status)}</span>
          <RemovalLine finding={f} notQueued={notQueued[f.id]} />
        </>
      ),
    },
    {
      id: 'pattern', label: t('sensitiveDataFindingsTab.table.pattern'),
      cell: (f) => <span className="text-xs text-muted-foreground" title={f.patternId}>{patternLabel(f.patternId)}{/* A finger has no tooltip, and a policy asks for this code. */}<code className="block break-all text-[11px] sm:hidden">{f.patternId}</code></span>,
    },
    {
      id: 'confidence', label: t('sensitiveDataFindingsTab.table.confidence'),
      cell: (f) => <span className="text-xs">{formatPercent(f.confidence, { maximumFractionDigits: 0 })}</span>,
    },
    ...(showOrg
      ? [{ id: 'organization', label: t('common:labels.organization'), cell: (f: Finding) => <span className="text-xs"><RowOrganization orgId={f.orgId} /></span> }]
      : []),
    {
      id: 'lastSeen', label: t('sensitiveDataFindingsTab.table.lastSeen'),
      cell: (f) => <span className="text-xs text-muted-foreground">{f.lastSeenAt ? formatDate(f.lastSeenAt) : <MissingValue reason="unknown" />}</span>,
    },
  ];
}
