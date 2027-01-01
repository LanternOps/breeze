import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ColumnChooser, useListPreferences, type ListColumn, type ObjectAction } from '../shared/list';
import { ListCards } from '../shared/list/ListCards';
import { ListTable, resolveColumns } from '../shared/list/ListTable';
import { RowActions } from '../shared/list/RowActions';
import type { ListContext, RowLayout } from '../shared/list/types';
import { blockerLabel, signupSourceLabel, type RecordedPromotionBlockers } from './TrustClassifierBanner';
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

const dateText = (value: string | null, missing = 'Not available') => (value ? formatDateTime(value, { fallback: 'Not available' }) : missing);

const displayValue = (value: string | number | null) => value ?? 'Not available';
const displayBoolean = (value: boolean | null) => value === null ? 'Not available' : value ? 'Yes' : 'No';

function EvidenceCardDetails({ card }: { card: EvidenceCard }) {
  return (
    <div className="space-y-5" data-testid={`trust-queue-card-${card.partner.id}`}>
      <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div><dt className="text-muted-foreground">User name</dt><dd className="font-medium">{displayValue(card.identity.userName)}</dd></div>
        <div><dt className="text-muted-foreground">Cardholder name</dt><dd className="font-medium">{displayValue(card.identity.cardholderName)}</dd></div>
        <div><dt className="text-muted-foreground">Names match</dt><dd className="font-medium">{displayBoolean(card.identity.namesMatch)}</dd></div>
        <div><dt className="text-muted-foreground">Billing region</dt><dd className="font-medium">{displayValue(card.billing.region)}</dd></div>
        <div><dt className="text-muted-foreground">Payment methods</dt><dd className="font-medium">{card.billing.distinctPaymentMethods}</dd></div>
        <div><dt className="text-muted-foreground">Payment failures</dt><dd className="font-medium">{card.billing.failedAttempts}</dd></div>
        <div><dt className="text-muted-foreground">Denials in last 24 h</dt><dd className="font-medium">{card.denials24h}</dd></div>
        <div>
          <dt className="text-muted-foreground">Matched suspended axes</dt>
          <dd className="font-medium">
            {card.matchedSuspendedAxes.length
              ? card.matchedSuspendedAxes.map((axis) => axis === 'email_domain' ? 'Email domain' : 'Billing card fingerprint').join(', ')
              : 'None'}
          </dd>
        </div>
        <div data-testid={`trust-queue-sending-domains-${card.partner.id}`}>
          <dt className="text-muted-foreground">Sending domains</dt>
          <dd className="font-medium">
            {card.sendingDomains.length
              ? card.sendingDomains.map((d) => `${d.domain} (${d.status})`).join(', ')
              : 'None'}
          </dd>
        </div>
      </dl>

      <div>
        <h3 className="text-sm font-semibold">Devices</h3>
        {card.devices.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">No enrolled devices</p>
        ) : (
          <div className="mt-2 overflow-x-auto rounded-md border">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted/40 text-xs uppercase text-muted-foreground">
                <tr><th className="px-3 py-2">Hostname</th><th className="px-3 py-2">Enrollment IP class</th><th className="px-3 py-2">Virtual</th></tr>
              </thead>
              <tbody className="divide-y">
                {card.devices.map((device, index) => (
                  <tr key={`${device.hostname}-${index}`}>
                    <td className="px-3 py-2 font-medium">{device.hostname}</td>
                    <td className="px-3 py-2">{device.enrollmentIpClass}</td>
                    <td className="px-3 py-2">{device.isVirtual ? 'Yes' : 'No'}</td>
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
  if (row.trustState !== 'probation') return <span className="text-muted-foreground">Held by restriction</span>;
  if (!row.promotionBlockers) return <span className="text-muted-foreground">Not evaluated yet</span>;
  const asOf = <div className="mt-1 text-muted-foreground">as of {dateText(row.promotionBlockers.evaluatedAt)}</div>;
  if (row.promotionBlockers.blockers.length === 0) return <><span className="text-muted-foreground">None</span>{asOf}</>;
  return (
    <>
      <ul className="space-y-0.5">
        {row.promotionBlockers.blockers.map((blocker) => <li key={blocker}>{blockerLabel(blocker)}</li>)}
      </ul>
      {asOf}
    </>
  );
}

const COLUMNS: ListColumn<TrustQueueRow>[] = [
  {
    id: 'partner', label: 'Partner', card: 'title', locked: true,
    cell: (row) => (
      <div className="min-w-32 [overflow-wrap:anywhere]">
        <span className="font-medium">{row.name}</span>
        <div className="text-xs font-normal text-muted-foreground">{row.slug}</div>
      </div>
    ),
  },
  { id: 'plan', label: 'Plan', cell: (row) => row.plan },
  {
    id: 'trustState', label: 'Trust state',
    cell: (row) => (
      <>
        {row.trustState}
        {row.fraudFlagRestore && (
          <div className="text-xs text-muted-foreground" data-testid={`trust-queue-fraud-restore-${row.id}`}>
            Billing fraud flag ({row.fraudFlagRestore.flags.length}); was {row.fraudFlagRestore.previousTrustState}
          </div>
        )}
      </>
    ),
  },
  {
    id: 'reason', label: 'Reason',
    cell: (row) => <div className="min-w-32 max-w-56 text-muted-foreground [overflow-wrap:anywhere]">{row.trustReason ?? 'Not available'}</div>,
  },
  { id: 'changed', label: 'Changed', cell: (row) => <span className="text-muted-foreground">{dateText(row.trustChangedAt)}</span> },
  {
    id: 'signupIp', label: 'Signup IP',
    cell: (row) => (
      <>
        <span>{row.signupIpClass}</span>
        <div className="text-xs text-muted-foreground">ASN {displayValue(row.signupIpAsn)}</div>
        <div className="text-xs text-muted-foreground" data-testid={`trust-queue-ip-source-${row.id}`}>{signupSourceLabel(row.signupIpClass, row.signupIpClassSource)}</div>
      </>
    ),
  },
  {
    id: 'blockers', label: 'Promotion blockers',
    cell: (row) => <div className="max-w-56 text-xs" data-testid={`trust-queue-blockers-${row.id}`}><BlockersCell row={row} /></div>,
  },
  { id: 'devices', label: 'Devices', align: 'right', cell: (row) => row.deviceCount },
  {
    id: 'reviewRequested', label: 'Review requested',
    cell: (row) => <span className="text-muted-foreground">{dateText(row.trustReviewRequestedAt, 'Not requested')}</span>,
  },
];
const COLUMN_IDS = COLUMNS.map(({ id }) => id);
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
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const prefs = useListPreferences({ listId: 'admin-trust-queue', columnIds: COLUMN_IDS, defaultColumns: COLUMN_IDS, lockedColumns: LOCKED });
  const visible = useMemo(() => new Set(prefs.visibleColumnIds), [prefs.visibleColumnIds]);
  const { shown, chooserItems } = useMemo(
    () => resolveColumns(COLUMNS, prefs.preferences.columns.map(({ id }) => id), visible, CONTEXT),
    [prefs.preferences, visible],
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
          aria-label={`${isExpanded ? 'Hide' : 'Show'} evidence for ${row.name}`}
          data-testid={`trust-queue-expand-${row.id}`}
          className="rounded p-2 hover:bg-muted md:p-1"
        >
          {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
      ),
      after: isExpanded
        ? <div className="py-3 text-foreground md:px-3">{row.card ? <EvidenceCardDetails card={row.card} /> : <p className="text-sm text-muted-foreground">Evidence is not available.</p>}</div>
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
    action('approve', 'Approve', (row) => onAction(row, 'approve'), { primary: true, accessibleName: (row) => `Approve ${row.name}` }),
    action('restore', 'Restore', onRestore, { visibleFor: (row) => Boolean(row.fraudFlagRestore) }),
    action('restrict', 'Restrict', (row) => onAction(row, 'restrict')),
    action('suspend', 'Suspend', (row) => onAction(row, 'suspend'), { confirm: 'destructive' }),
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
        label="Partner trust queue"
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
