import { useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ColumnChooser, useListPreferences, type ListColumn, type ObjectAction } from '../shared/list';
import { ListCards } from '../shared/list/ListCards';
import { ListTable, resolveColumns } from '../shared/list/ListTable';
import { RowActions } from '../shared/list/RowActions';
import type { ListContext, RowLayout } from '../shared/list/types';
import type { RecordedPromotionBlockers } from './TrustClassifierBanner';
import type { TrustAction } from './TrustActionDialog';

type EvidenceCard = {
  partner: {
    id: string;
    name: string;
    slug: string;
    plan: string;
    status: string;
    trustState: string;
  };
  signup: { ip: string | null; ipClass: string; asn: number | null; source?: string | null };
  emailDomain: { domain: string | null; ageDays: null; hasMx: boolean | null };
  identity: {
    userName: string | null;
    userEmail: string | null;
    cardholderName: string | null;
    namesMatch: boolean | null;
  };
  billing: {
    distinctPaymentMethods: number;
    failedAttempts: number;
    region: string | null;
  };
  devices: Array<{
    hostname: string;
    enrollmentIpClass: string;
    isVirtual: boolean;
    enrollmentIp: string | null;
  }>;
  denials24h: number;
  sendingDomains: Array<{ domain: string; status: string; verifiedAt: string | null }>;
  matchedSuspendedAxes: Array<'email_domain' | 'billing_card_fingerprint'>;
};

export type TrustQueueRow = {
  id: string;
  name: string;
  slug: string;
  plan: string;
  status: string;
  trustState: string;
  trustReason: string | null;
  trustChangedAt: string | null;
  trustReviewRequestedAt: string | null;
  createdAt: string;
  signupIp: string | null;
  signupIpClass: string;
  signupIpAsn: number | null;
  signupIpClassSource?: string | null;
  deviceCount: number;
  promotionBlockers?: RecordedPromotionBlockers | null;
  card?: EvidenceCard;
  /** A restriction from a billing fraud flag that Restore can undo (billing#51). */
  fraudFlagRestore?: FraudFlagRestore | null;
};

export type FraudFlagRestore = {
  previousTrustState: string;
  restrictedAt: string;
  /** Exactly the restriction's flag rows; the restore must name all of them. */
  flags: Array<{ id: string; kind: string; stripeObjectId: string; outcome: string }>;
};

type T = TFunction<'admin'>;

/** A code that this page does not know is shown as the server sent it. */
export const trustStateLabel = (t: T, state: string): string => t(/* i18n-dynamic */ `admin.trustQueue.trustStates.${state}`, { defaultValue: state });
const accountStateLabel = (t: T, status: string): string => t(/* i18n-dynamic */ `admin.trustQueue.accountStates.${status}`, { defaultValue: status });
const ipClassLabel = (t: T, ipClass: string): string => t(/* i18n-dynamic */ `admin.trustQueue.ipClasses.${ipClass}`, { defaultValue: ipClass });
const blockerLabel = (t: T, blocker: string): string => t(/* i18n-dynamic */ `admin.trustQueue.blockers.${blocker}`, { defaultValue: blocker });
const axisLabel = (t: T, axis: string): string => t(/* i18n-dynamic */ `admin.trustQueue.evidence.axes.${axis}`, { defaultValue: axis });

/** How the stored class of the signup address was found. */
function ipSourceLabel(t: T, ipClass: string, source: string | null | undefined): string {
  if (!source) return t('admin.trustQueue.ipSources.notRecorded');
  if (source === 'offline') return ipClass === 'unknown' ? t('admin.trustQueue.ipSources.nothingFound') : t('admin.trustQueue.ipSources.baseline');
  if (source === 'offline-partial') return t('admin.trustQueue.ipSources.torOnly');
  if (source === 'none') return t('admin.trustQueue.ipSources.privateAddress');
  return source;
}

function dateText(t: T, value: string | null, missing = t('admin.trustQueue.notAvailable')): string {
  return value ? formatDateTime(value, { fallback: t('admin.trustQueue.notAvailable') }) : missing;
}
const displayValue = (t: T, value: string | number | null) => value ?? t('admin.trustQueue.notAvailable');
const displayBoolean = (t: T, value: boolean | null) =>
  value === null ? t('admin.trustQueue.notAvailable') : value ? t('admin.trustQueue.yes') : t('admin.trustQueue.no');

function EvidenceCardDetails({ card }: { card: EvidenceCard }) {
  const { t } = useTranslation('admin');
  return (
    <div className="space-y-5" data-testid={`trust-queue-card-${card.partner.id}`}>
      <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div><dt className="text-muted-foreground">{t('admin.trustQueue.evidence.userName')}</dt><dd className="font-medium">{displayValue(t, card.identity.userName)}</dd></div>
        <div><dt className="text-muted-foreground">{t('admin.trustQueue.evidence.cardholderName')}</dt><dd className="font-medium">{displayValue(t, card.identity.cardholderName)}</dd></div>
        <div><dt className="text-muted-foreground">{t('admin.trustQueue.evidence.namesMatch')}</dt><dd className="font-medium">{displayBoolean(t, card.identity.namesMatch)}</dd></div>
        <div><dt className="text-muted-foreground">{t('admin.trustQueue.evidence.billingRegion')}</dt><dd className="font-medium">{displayValue(t, card.billing.region)}</dd></div>
        <div><dt className="text-muted-foreground">{t('admin.trustQueue.evidence.paymentMethods')}</dt><dd className="font-medium">{card.billing.distinctPaymentMethods}</dd></div>
        <div><dt className="text-muted-foreground">{t('admin.trustQueue.evidence.paymentFailures')}</dt><dd className="font-medium">{card.billing.failedAttempts}</dd></div>
        <div><dt className="text-muted-foreground">{t('admin.trustQueue.evidence.denials')}</dt><dd className="font-medium">{card.denials24h}</dd></div>
        <div>
          <dt className="text-muted-foreground">{t('admin.trustQueue.evidence.matchedAxes')}</dt>
          <dd className="font-medium">
            {card.matchedSuspendedAxes.length
              ? card.matchedSuspendedAxes.map((axis) => axisLabel(t, axis)).join(', ')
              : t('admin.trustQueue.none')}
          </dd>
        </div>
        <div data-testid={`trust-queue-sending-domains-${card.partner.id}`}>
          <dt className="text-muted-foreground">{t('admin.trustQueue.evidence.sendingDomains')}</dt>
          <dd className="font-medium">
            {card.sendingDomains.length
              ? card.sendingDomains.map((d) => `${d.domain} (${d.status})`).join(', ')
              : t('admin.trustQueue.none')}
          </dd>
        </div>
      </dl>

      <div>
        <h3 className="text-sm font-semibold">{t('admin.trustQueue.evidence.devices')}</h3>
        {card.devices.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">{t('admin.trustQueue.evidence.noDevices')}</p>
        ) : (
          <div className="mt-2 overflow-x-auto rounded-md border">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted/40 text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">{t('admin.trustQueue.evidence.hostname')}</th>
                  <th className="px-3 py-2">{t('admin.trustQueue.evidence.enrollmentIpClass')}</th>
                  <th className="px-3 py-2">{t('admin.trustQueue.evidence.virtual')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {card.devices.map((device, index) => (
                  <tr key={`${device.hostname}-${index}`}>
                    <td className="px-3 py-2 font-medium">{device.hostname}</td>
                    <td className="px-3 py-2">{ipClassLabel(t, device.enrollmentIpClass)}</td>
                    <td className="px-3 py-2">{displayBoolean(t, device.isVirtual)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function BlockersCell({ row }: { row: TrustQueueRow }) {
  const { t } = useTranslation('admin');
  if (row.trustState !== 'probation') return <span className="text-muted-foreground">{t('admin.trustQueue.blockers.heldByRestriction')}</span>;
  if (!row.promotionBlockers) return <span className="text-muted-foreground">{t('admin.trustQueue.blockers.notEvaluated')}</span>;
  const asOf = <div className="mt-1 text-muted-foreground">{t('admin.trustQueue.blockers.asOf', { date: dateText(t, row.promotionBlockers.evaluatedAt) })}</div>;
  if (row.promotionBlockers.blockers.length === 0) return <><span className="text-muted-foreground">{t('admin.trustQueue.none')}</span>{asOf}</>;
  return (
    <>
      <ul className="space-y-0.5">
        {row.promotionBlockers.blockers.map((blocker) => <li key={blocker}>{blockerLabel(t, blocker)}</li>)}
      </ul>
      {asOf}
    </>
  );
}

const columnsOf = (t: T): ListColumn<TrustQueueRow>[] => [
  {
    id: 'partner', label: t('admin.trustQueue.columns.partner'), card: 'title', locked: true,
    cell: (row) => (
      <div className="min-w-32 [overflow-wrap:anywhere]">
        <span className="font-medium">{row.name}</span>
        <div className="text-xs font-normal text-muted-foreground">{row.slug}</div>
        {row.status !== 'active' && (
          <div
            className={`text-xs font-medium ${row.status === 'suspended' ? 'text-destructive-ink' : 'text-muted-foreground'}`}
            data-testid={`trust-queue-account-${row.id}`}
          >
            {accountStateLabel(t, row.status)}
          </div>
        )}
      </div>
    ),
  },
  { id: 'plan', label: t('admin.trustQueue.columns.plan'), cell: (row) => row.plan },
  {
    id: 'trustState', label: t('admin.trustQueue.columns.trustState'),
    cell: (row) => (
      <>
        {trustStateLabel(t, row.trustState)}
        {row.fraudFlagRestore && (
          <div className="text-xs text-muted-foreground" data-testid={`trust-queue-fraud-restore-${row.id}`}>
            {t('admin.trustQueue.fraudFlag', { flags: row.fraudFlagRestore.flags.length, state: trustStateLabel(t, row.fraudFlagRestore.previousTrustState) })}
          </div>
        )}
      </>
    ),
  },
  {
    id: 'reason', label: t('admin.trustQueue.columns.reason'),
    cell: (row) => <div className="min-w-32 max-w-56 text-muted-foreground [overflow-wrap:anywhere]">{row.trustReason ?? t('admin.trustQueue.notAvailable')}</div>,
  },
  { id: 'changed', label: t('admin.trustQueue.columns.changed'), cell: (row) => <span className="text-muted-foreground">{dateText(t, row.trustChangedAt)}</span> },
  {
    id: 'signupIp', label: t('admin.trustQueue.columns.signupIp'),
    cell: (row) => (
      <>
        <span>{ipClassLabel(t, row.signupIpClass)}</span>
        <div className="text-xs text-muted-foreground">ASN {displayValue(t, row.signupIpAsn)}</div>
        <div className="text-xs text-muted-foreground" data-testid={`trust-queue-ip-source-${row.id}`}>{ipSourceLabel(t, row.signupIpClass, row.signupIpClassSource)}</div>
      </>
    ),
  },
  {
    id: 'blockers', label: t('admin.trustQueue.columns.blockers'),
    cell: (row) => <div className="max-w-56 text-xs" data-testid={`trust-queue-blockers-${row.id}`}><BlockersCell row={row} /></div>,
  },
  { id: 'devices', label: t('admin.trustQueue.columns.devices'), align: 'right', cell: (row) => row.deviceCount },
  {
    id: 'reviewRequested', label: t('admin.trustQueue.columns.reviewRequested'),
    cell: (row) => <span className="text-muted-foreground">{dateText(t, row.trustReviewRequestedAt, t('admin.trustQueue.notRequested'))}</span>,
  },
];
const COLUMN_IDS = ['partner', 'plan', 'trustState', 'reason', 'changed', 'signupIp', 'blockers', 'devices', 'reviewRequested'];
const LOCKED = ['partner'];
/** No column depends on the organization or on a permission. */
const CONTEXT: ListContext = { scope: 'all', orgId: null, permissions: new Set() };
const rowId = (row: TrustQueueRow) => row.id;
/** The server has one order, in which the queue is worked through, and takes no other. */
const noSort = () => {};
const applies = () => true as const;
const permits = () => true;

interface TrustQueueListProps {
  rows: TrustQueueRow[];
  /** The server has more partners than these. */
  more: boolean;
  onAction: (row: TrustQueueRow, action: TrustAction) => void;
  onRestore: (row: TrustQueueRow) => void;
}

/**
 * The partners read so far, drawn with the parts of the shared list. Not
 * `ObjectList`: it turns pages, and this queue is read on with "Load more", so
 * that a partner who was looked at stays in place.
 */
export function TrustQueueList({ rows, more, onAction, onRestore }: TrustQueueListProps) {
  const { t } = useTranslation('admin');
  const columns = useMemo(() => columnsOf(t), [t]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const prefs = useListPreferences({ listId: 'admin-trust-queue', columnIds: COLUMN_IDS, defaultColumns: COLUMN_IDS, lockedColumns: LOCKED });
  const visible = useMemo(() => new Set(prefs.visibleColumnIds), [prefs.visibleColumnIds]);
  const { shown, chooserItems } = useMemo(
    () => resolveColumns(columns, prefs.preferences.columns.map(({ id }) => id), visible, CONTEXT),
    [columns, prefs.preferences, visible],
  );

  const toggle = (id: string) => setExpanded((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const rowLayout = (row: TrustQueueRow): RowLayout => {
    const isExpanded = expanded.has(row.id);
    return {
      lead: (
        <button
          type="button"
          onClick={() => toggle(row.id)}
          aria-expanded={isExpanded}
          aria-label={isExpanded ? t('admin.trustQueue.evidence.hide', { name: row.name }) : t('admin.trustQueue.evidence.show', { name: row.name })}
          data-testid={`trust-queue-expand-${row.id}`}
          className="rounded p-2 hover:bg-muted md:p-1"
        >
          {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
      ),
      after: isExpanded
        ? <div className="py-3 text-foreground md:px-3">{row.card ? <EvidenceCardDetails card={row.card} /> : <p className="text-sm text-muted-foreground">{t('admin.trustQueue.evidence.missing')}</p>}</div>
        : undefined,
    };
  };

  const action = (id: string, label: string, run: (row: TrustQueueRow) => void, more: Partial<ObjectAction<TrustQueueRow, never>> = {}): ObjectAction<TrustQueueRow, never> => ({
    id,
    label,
    surfaces: ['row'],
    appliesTo: applies,
    run: async (targets) => {
      const row = targets.mode === 'ids' ? rows.find((candidate) => candidate.id === targets.ids[0]) : undefined;
      if (row) run(row);
    },
    ...more,
  });
  const actions = [
    action('approve', t('admin.trustQueue.actions.approve'), (row) => onAction(row, 'approve'), { primary: true, accessibleName: (row) => t('admin.trustQueue.actions.approveName', { name: row.name }) }),
    action('restore', t('admin.trustQueue.actions.restore'), onRestore, { visibleFor: (row) => Boolean(row.fraudFlagRestore) }),
    action('restrict', t('admin.trustQueue.actions.restrict'), (row) => onAction(row, 'restrict')),
    action('suspend', t('admin.trustQueue.actions.suspend'), (row) => onAction(row, 'suspend'), { confirm: 'destructive' }),
  ];
  const rowActions = (testId: string) => (row: TrustQueueRow) => (
    <RowActions row={row} rowId={row.id} rowLabel={row.name} actions={actions} permits={permits} testId={testId} />
  );

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground" data-testid="trust-queue-count">
          {more ? t('admin.trustQueue.loadedMore', { loaded: rows.length }) : t('admin.trustQueue.loadedAll', { loaded: rows.length })}
        </p>
        <ColumnChooser
          items={chooserItems}
          visibleIds={visible}
          onToggle={prefs.toggleColumn}
          onMove={prefs.moveColumn}
          onReset={prefs.resetColumns}
          testId="trust-queue-columns"
        />
      </div>
      <ListTable
        label={t('admin.trustQueue.title')}
        columns={shown}
        rows={rows}
        getRowId={rowId}
        sort={null}
        onSort={noSort}
        // The evidence of a partner takes a row of its own.
        total={more ? null : rows.length + rows.filter((row) => expanded.has(row.id)).length}
        offset={0}
        rowLayout={rowLayout}
        renderRowActions={rowActions('trust-queue')}
        cards={(
          <ListCards
            columns={shown}
            rows={rows}
            getRowId={rowId}
            sort={null}
            onSortChange={noSort}
            rowLayout={rowLayout}
            renderRowActions={rowActions('trust-queue-cards')}
            testId="trust-queue-cards"
          />
        )}
        testId="trust-queue"
      />
    </div>
  );
}
