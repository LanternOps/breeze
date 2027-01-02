import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Check, ChevronDown, ChevronRight, X } from 'lucide-react';
import { formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import { cn } from '@/lib/utils';
import { CardActions, CardField, DataCard } from '../shared/ResponsiveTable';
import { DeviceCell } from '../shared/list';
import { TICKED_CARD_CLASS, type ListRowSelection } from '../shared/list/parts';
import { SelectRowBox } from '../shared/list/SelectBoxes';
import { MissingValue } from '../shared/states';
import { CisBaselineLink } from './CisBaselineLink';
import { deviceLabel, isApprovable, isDecidable, requestReason, type RefusalReason, type Remediation } from './cisRemediation';

/** What the dispatch writes as `details.returnedForReapprovalReason` (jobs/cisJobs.ts, API). */
const RETURN_REASONS = ['approval_expired', 'approver_lacks_execute'] as const;

/** Why an approved action went back for a new approval, while it waits for one. */
const returnReason = (rem: Remediation) =>
  RETURN_REASONS.find((reason) => rem.status === 'pending_approval' && rem.details?.returnedForReapprovalReason === reason) ?? null;

/** The device moved before the change was sent. The only reason without a text of its own in `details.error`. */
const movedBeforeDispatch = (rem: Remediation) =>
  rem.status === 'cancelled' && rem.details?.cancelledReason === 'device_org_changed_before_dispatch';

/** What the server, the device or the queue says about an action that ended without its change. */
const endText = (rem: Remediation) => {
  const text = rem.status === 'failed' || rem.status === 'cancelled' ? rem.details?.error ?? rem.details?.queueError : null;
  return typeof text === 'string' && text.trim() ? text : null;
};

const hasEvidence = (rem: Remediation) =>
  Boolean(requestReason(rem) || rem.approvedBy || rem.approvedAt || rem.approvalNote || rem.beforeState || rem.afterState || rem.rollbackHint);

const statusBadge: Record<string, string> = {
  pending_approval: 'bg-amber-500/20 text-amber-800 border-amber-500/40',
  queued: 'bg-blue-500/20 text-blue-700 border-blue-500/30',
  in_progress: 'bg-sky-500/20 text-sky-700 border-sky-500/30',
  completed: 'bg-emerald-500/20 text-emerald-700 border-emerald-500/30',
  failed: 'bg-red-500/20 text-red-700 border-red-500/40',
  cancelled: 'bg-gray-500/20 text-gray-700 border-gray-500/30',
};

const approvalBadge: Record<string, string> = {
  pending: 'bg-amber-500/20 text-amber-800 border-amber-500/40',
  approved: 'bg-emerald-500/20 text-emerald-700 border-emerald-500/30',
  rejected: 'bg-red-500/20 text-red-700 border-red-500/40',
};

/** The column of the device stays in view while the table scrolls: nobody decides about a row without seeing whose it is. */
export const DEVICE_TH = 'sticky left-0 z-[1] bg-muted px-4 py-3';
const DEVICE_TD = 'sticky left-0 z-[1] bg-card px-4 py-3';
/** The buttons stay in view only where the table is wide enough for them beside the device. */
export const DECISION_TH = 'bg-muted px-4 py-3 text-right @3xl:sticky @3xl:right-0 @3xl:z-[1]';
const DECISION_TD = 'bg-card px-4 py-3 text-right @3xl:sticky @3xl:right-0 @3xl:z-[1]';

interface RemediationProps {
  rem: Remediation;
  /** The name of its organization, when it is known. */
  orgName: string | undefined;
  /** The boxes of the list; null for a person who may not decide. */
  boxes: ListRowSelection<Remediation> | null;
  /** Why it was not decided as asked, while that still holds. */
  refusal: RefusalReason | null;
  expanded: boolean;
  onToggle: () => void;
  /** The list is being read again. */
  reading: boolean;
  onAsk: (approved: boolean) => void;
}

/** In a table row and in a card the same parts have test ids of their own. */
type PartProps = { rem: Remediation; testId: string };

/** For a part that cuts a name with `truncate`. */
const WHOLE_NAME = '[&_.truncate]:line-clamp-none [&_.truncate]:whitespace-normal [&_.truncate]:wrap-break-word [&_.truncate]:[word-break:normal]';

function Device({ rem, orgName }: { rem: Remediation; orgName: string | undefined }) {
  // With all organizations in view the cell names the device's own.
  return (
    <DeviceCell
      device={{ id: rem.deviceId, name: deviceLabel(rem), hostname: rem.deviceHostname, orgId: rem.orgId, orgName }}
      // Two names can differ in their last letters only, so a long one goes on in the next line.
      className={cn('sm:min-w-40 sm:max-w-64', WHOLE_NAME)}
    />
  );
}

function Baseline({ rem }: { rem: Remediation }) {
  return rem.baselineId && rem.baselineName ? <CisBaselineLink id={rem.baselineId} name={rem.baselineName} /> : <MissingValue reason="none" />;
}

function Status({ rem, testId }: PartProps) {
  const { t } = useTranslation('security');
  return (
    <>
      <span
        className={cn(
          'inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold',
          statusBadge[rem.status] ?? statusBadge.cancelled
        )}
      >
        {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.status.${rem.status}`, {
          defaultValue: rem.status.replace(/_/g, ' '),
        })}
      </span>
      {movedBeforeDispatch(rem) && (
        <p data-testid={`${testId}-cancelled-${rem.id}`} className="mt-1 max-w-56 text-xs text-muted-foreground">
          {t('cisHardeningCisRemediationsTab.cancelled.device_org_changed_before_dispatch')}
        </p>
      )}
      {endText(rem) && (
        <p data-testid={`${testId}-end-${rem.id}`} title={endText(rem)!} className="mt-1 max-w-56 sm:line-clamp-2 text-xs text-muted-foreground">
          {endText(rem)}
        </p>
      )}
    </>
  );
}

function Approval({ rem }: { rem: Remediation }) {
  const { t } = useTranslation('security');
  return (
    <span
      className={cn(
        'inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold',
        approvalBadge[rem.approvalStatus] ?? approvalBadge.pending
      )}
    >
      {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.approval.${rem.approvalStatus}`, {
        defaultValue: rem.approvalStatus.replace(/_/g, ' '),
      })}
    </span>
  );
}

function Toggle({ rem, testId, expanded, onToggle }: PartProps & Pick<RemediationProps, 'expanded' | 'onToggle'>) {
  const { t } = useTranslation('security');
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-label={t('cisHardeningCisRemediationsTab.detail.toggle')}
      data-testid={`${testId}-toggle-${rem.id}`}
      className="rounded-md p-1 hover:bg-muted"
    >
      <Chevron className="h-4 w-4 text-muted-foreground" />
    </button>
  );
}

const hasReason = (rem: Remediation, refusal: RefusalReason | null) => Boolean(returnReason(rem) || refusal);
const reasonId = (rem: Remediation, testId: string) => `${testId}-reason-${rem.id}`;

/** Why it waits again, and why it was not decided as asked. The buttons point at it. */
function Reason({ rem, testId, refusal, className }: PartProps & { refusal: RefusalReason | null; className?: string }) {
  const { t } = useTranslation('security');
  const returned = returnReason(rem);
  return (
    <div id={reasonId(rem, testId)} className={cn('space-y-1 text-xs', className)}>
      {returned && (
        <p data-testid={`${testId}-returned-${rem.id}`} className="text-muted-foreground">
          {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.returned.${returned}`)}
        </p>
      )}
      {refusal && (
        <p data-testid={`${testId}-refused-${rem.id}`} className="text-destructive">
          {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.bulk.${refusal}`)}
        </p>
      )}
    </div>
  );
}

/** Approve and Reject of a request that waits. None from a row that is being read again: it may be decided already. */
function Buttons({ rem, testId, refusal, reading, onAsk }: PartProps & Pick<RemediationProps, 'refusal' | 'reading' | 'onAsk'>) {
  const { t } = useTranslation('security');
  const describedBy = hasReason(rem, refusal) ? reasonId(rem, testId) : undefined;
  return (
    <div className="inline-flex gap-2">
      <button
        type="button"
        onClick={() => onAsk(true)}
        disabled={reading || !isApprovable(rem)}
        title={isApprovable(rem) ? undefined : t('cisHardeningCisRemediationsTab.bulk.rollback')}
        aria-describedby={describedBy}
        data-testid={`${testId}-approve-${rem.id}`}
        className="inline-flex h-8 items-center gap-1 rounded-md border px-2.5 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Check className="h-3.5 w-3.5" aria-hidden="true" />
        {t('cisHardeningCisRemediationsTab.decision.approve')}
      </button>
      <button
        type="button"
        onClick={() => onAsk(false)}
        disabled={reading}
        aria-describedby={describedBy}
        data-testid={`${testId}-reject-${rem.id}`}
        className="inline-flex h-8 items-center gap-1 rounded-md border px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
        {t('cisHardeningCisRemediationsTab.decision.reject')}
      </button>
    </div>
  );
}

function Evidence({ rem }: { rem: Remediation }) {
  const { t } = useTranslation('security');
  return hasEvidence(rem) ? (
  <dl className="grid gap-3 text-sm sm:grid-cols-2">
    {requestReason(rem) && (
      <div className="sm:col-span-2">
        <dt className="text-xs font-semibold uppercase text-muted-foreground">
          {t('cisHardeningCisRemediationsTab.detail.reason')}
        </dt>
        <dd className="wrap-break-word">{requestReason(rem)}</dd>
      </div>
    )}
    <div>
      <dt className="text-xs font-semibold uppercase text-muted-foreground">
        {t('cisHardeningCisRemediationsTab.detail.approvedBy')}
      </dt>
      <dd>{rem.approverName ?? (rem.approvedBy ? t('cisHardeningCisRemediationsTab.detail.unknownApprover') : '-')}</dd>
    </div>
    <div>
      <dt className="text-xs font-semibold uppercase text-muted-foreground">
        {t('cisHardeningCisRemediationsTab.detail.approvedAt')}
      </dt>
      <dd>{rem.approvedAt ? formatDateTime(rem.approvedAt) : '-'}</dd>
    </div>
    {rem.approvalNote && (
      <div className="sm:col-span-2">
        <dt className="text-xs font-semibold uppercase text-muted-foreground">
          {t('cisHardeningCisRemediationsTab.detail.note')}
        </dt>
        <dd>{rem.approvalNote}</dd>
      </div>
    )}
    <div>
      <dt className="text-xs font-semibold uppercase text-muted-foreground">
        {t('cisHardeningCisRemediationsTab.detail.beforeState')}
      </dt>
      <dd>
        <pre className="overflow-x-auto rounded-md border bg-card p-2 text-xs">{rem.beforeState ? JSON.stringify(rem.beforeState, null, 2) : '-'}</pre>
      </dd>
    </div>
    <div>
      <dt className="text-xs font-semibold uppercase text-muted-foreground">
        {t('cisHardeningCisRemediationsTab.detail.afterState')}
      </dt>
      <dd>
        <pre className="overflow-x-auto rounded-md border bg-card p-2 text-xs">{rem.afterState ? JSON.stringify(rem.afterState, null, 2) : '-'}</pre>
      </dd>
    </div>
    <div className="sm:col-span-2">
      <dt className="text-xs font-semibold uppercase text-muted-foreground">
        {t('cisHardeningCisRemediationsTab.detail.rollbackHint')}
      </dt>
      <dd>{rem.rollbackHint ?? '-'}</dd>
    </div>
  </dl>
) : (
  <p className="text-center text-sm text-muted-foreground">
    {t('cisHardeningCisRemediationsTab.detail.noEvidence')}
  </p>
);
}

const actionLabel = (rem: Remediation, t: ReturnType<typeof useTranslation<'security'>>['t']) =>
  t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.actions.${rem.action}`, { defaultValue: rem.action });

/** One request in the table: its row, the line that says why it was not decided, and its evidence. */
export function RemediationRow({ rem, orgName, boxes, refusal, expanded, onToggle, reading, onAsk }: RemediationProps) {
  const { t } = useTranslation('security');
  const testId = 'cis-remediation';
  const columnCount = boxes ? 11 : 9;
  const reason = hasReason(rem, refusal);
  return (
    <>
      <tr className={cn('text-sm', reason && 'border-b-0')} data-testid={`cis-remediation-row-${rem.id}`}>
        {boxes && (
          <td className="py-3 pl-4">
            <SelectRowBox row={rem} id={rem.id} selection={boxes} testId={`cis-remediation-select-${rem.id}`} />
          </td>
        )}
        <td className="px-4 py-3">
          <Toggle rem={rem} testId={testId} expanded={expanded} onToggle={onToggle} />
        </td>
        <td className="px-4 py-3">
          <code className="font-mono text-xs">{rem.checkId}</code>
        </td>
        <td className={cn(DEVICE_TD, 'font-medium')} title={rem.deviceHostname}>
          <Device rem={rem} orgName={orgName} />
        </td>
        {/* Its link stops beside the device when the keyboard brings it into view, not under it. */}
        <td className="px-4 py-3 [&_a]:scroll-ml-72"><Baseline rem={rem} /></td>
        <td className="px-4 py-3 capitalize text-muted-foreground">{actionLabel(rem, t)}</td>
        <td className="px-4 py-3"><Status rem={rem} testId={testId} /></td>
        <td className="px-4 py-3"><Approval rem={rem} /></td>
        <td className="px-4 py-3 text-xs text-muted-foreground" title={formatDateTime(rem.createdAt)}>
          {formatRelativeTime(rem.createdAt)}
        </td>
        <td className="px-4 py-3 text-xs text-muted-foreground" title={rem.executedAt ? formatDateTime(rem.executedAt) : undefined}>
          {rem.executedAt ? formatRelativeTime(rem.executedAt) : '-'}
        </td>
        {boxes && (
          <td className={DECISION_TD}>
            {isDecidable(rem) && <Buttons rem={rem} testId={testId} refusal={refusal} reading={reading} onAsk={onAsk} />}
          </td>
        )}
      </tr>
      {reason && (
        <tr>
          <td colSpan={columnCount} className="px-4 pb-3">
            {/* As wide as what is in view of the table, so that no column and no scrolling cuts the sentence. */}
            <Reason rem={rem} testId={testId} refusal={refusal} className="sticky left-4 w-[calc(100cqw-2rem)]" />
          </td>
        </tr>
      )}
      {expanded && (
        <tr data-testid={`cis-remediation-detail-${rem.id}`}>
          <td colSpan={columnCount} className="bg-muted/20 px-4 py-3"><Evidence rem={rem} /></td>
        </tr>
      )}
    </>
  );
}

/** One request on a phone: what is decided about stands above the buttons. */
export function RemediationCard({ rem, orgName, boxes, refusal, expanded, onToggle, reading, onAsk }: RemediationProps) {
  const { t } = useTranslation('security');
  const testId = 'cis-remediation-card';
  return (
    <li data-testid={`cis-remediation-card-${rem.id}`}>
      <DataCard className={boxes?.isSelected(rem.id) ? TICKED_CARD_CLASS : undefined}>
        <div className="flex items-start gap-3">
          {boxes && (
            // A finger needs 40 px: the area goes 10 px past the box on each side, as on the cards of `ListCards`.
            <label className="relative mt-0.5 h-5 w-5 shrink-0 before:absolute before:-inset-2.5 before:content-['']">
              <SelectRowBox row={rem} id={rem.id} selection={boxes} testId={`cis-remediation-card-select-${rem.id}`} />
            </label>
          )}
          <div className="min-w-0 flex-1">
            <code className="font-mono text-xs">{rem.checkId}</code>
            <Device rem={rem} orgName={orgName} />
          </div>
          <Toggle rem={rem} testId={testId} expanded={expanded} onToggle={onToggle} />
        </div>
        <div className="mt-2 space-y-1">
          <CardField label={t('cisHardeningCisRemediationsTab.table.baseline')} className={WHOLE_NAME}><Baseline rem={rem} /></CardField>
          <CardField label={t('cisHardeningCisRemediationsTab.table.action')}><span className="capitalize">{actionLabel(rem, t)}</span></CardField>
          <CardField label={t('cisHardeningCisRemediationsTab.table.status')}><Status rem={rem} testId={testId} /></CardField>
          <CardField label={t('cisHardeningCisRemediationsTab.table.approval')}><Approval rem={rem} /></CardField>
          <CardField label={t('cisHardeningCisRemediationsTab.table.requested')}>{formatRelativeTime(rem.createdAt)}</CardField>
          {rem.executedAt && (
            <CardField label={t('cisHardeningCisRemediationsTab.table.completed')}>{formatRelativeTime(rem.executedAt)}</CardField>
          )}
        </div>
        {hasReason(rem, refusal) && <Reason rem={rem} testId={testId} refusal={refusal} className="mt-2" />}
        {expanded && (
          <div data-testid={`cis-remediation-card-detail-${rem.id}`} className="mt-3 border-t pt-3"><Evidence rem={rem} /></div>
        )}
        {boxes && isDecidable(rem) && (
          <CardActions className="flex justify-end">
            <Buttons rem={rem} testId={testId} refusal={refusal} reading={reading} onAsk={onAsk} />
          </CardActions>
        )}
      </DataCard>
    </li>
  );
}
