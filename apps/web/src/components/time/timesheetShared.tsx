// What the views of the timesheet share: an entry, its name and figures, the
// technicians, and approving.
import { useCallback, useEffect, useRef, useState } from 'react';
import { billedLaborMinutes, laborHours } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { watchOutcome } from '../../lib/billingWrite';
import { handleActionError, runAction } from '../../lib/runAction';
import { formatMinutes } from '../../lib/timeFormat';
import { fetchWithAuth } from '../../stores/auth';
import { loadErrorFromThrown } from '../shared/states/loadError';
import { readBody } from '../shared/states/useRead';
import { showToast } from '../shared/Toast';
import type { WorkTypeOption } from '../shared/WorkTypeSelect';
import type { BillingOutcomeStamp } from './BillingOutcome';

type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface TsEntry extends BillingOutcomeStamp {
  billingOverridden?: boolean;
  workTypeId?: string | null;
  workType?: WorkTypeOption | null;
  id: string;
  startedAt: string;
  endedAt: string | null;
  durationMinutes: number;
  /** #4628 §3.5 billed quantity after the card's minimum/rounding. Absent or
   *  null on a pre-feature row — then the duration is what bills. */
  billableMinutes?: number | null;
  description: string | null;
  isBillable: boolean;
  hourlyRate: string | null;
  /** Snapshot stamped when the rate was set; null only while hourlyRate is null. */
  currencyCode: string | null;
  /** `billed` locks startedAt/endedAt/isBillable/hourlyRate server-side (409 ENTRY_BILLED
   *  if any of them is PRESENT in a PATCH) — only the description may change. */
  billingStatus?: 'not_billed' | 'billed' | 'no_charge' | 'contract' | 'awaiting_approval';
  /** W06 (#3900) server-stamped provenance. Absent on an API predating the
   *  column — render nothing rather than guessing 'manual'. */
  source?: string | null;
  isApproved: boolean;
  /** Null for a standalone entry (no ticket). */
  ticketId: string | null;
  /** Null for a standalone entry (the timesheet left-joins tickets). */
  ticketNumber: string | null;
  ticketSubject: string | null;
  /** Null for an entry without an organization; absent on an older API. */
  orgId?: string | null;
  orgName?: string | null;
  /** Absent on an older API. */
  userId?: string;
  userName: string;
}

/** #4628 §3.5 — one line naming the worked time whenever a minimum or the
 *  card's rounding moved the billed quantity. Returns null when they agree.
 *  The rounding itself is the shared labour rule (#9561, `laborHours`); only
 *  the locale key differs from TicketTimeBilling's copy. */
export function billedVsWorked(
  t: Translate,
  durationMinutes: number | null,
  billableMinutes: number | null | undefined
): string | null {
  const worked = laborHours(durationMinutes ?? 0);
  const billed = laborHours(billedLaborMinutes({ billableMinutes, durationMinutes }));
  if (worked === billed) return null;
  return t('longTail.time.TimesheetPage.billedVsWorked', { worked, billed });
}

/** What a control says about its entry: ticket, note and duration. */
export const entryName = (t: Translate, entry: TsEntry): string => [
  entry.ticketNumber,
  entry.description || entry.ticketSubject || t('longTail.time.TimesheetPage.noDescription'),
  entry.endedAt ? formatMinutes(entry.durationMinutes) : t('longTail.time.TimesheetPage.running'),
].filter(Boolean).join(', ');

export const FRIENDLY: Record<string, string> = {
  ADMIN_REQUIRED: 'friendly.adminRequired',
  APPROVED_IMMUTABLE: 'friendly.approvedImmutable',
  NOT_OWN_ENTRY: 'friendly.notOwnEntry',
  ENTRY_BILLED: 'friendly.entryBilledEdit',
  ENTRY_DRAWN_BY_BLOCK: 'friendly.entryDrawnByBlock',
  INVALID_RANGE: 'times.endNotAfterStart',
};

// Why entries were left out of an approval; any other code is "could not be changed".
const SKIP_REASONS: Record<string, string> = {
  ENTRY_RUNNING: 'skipped.running',
  ENTRY_NOT_FOUND: 'skipped.notFound',
};

/** The most entries the API approves in one request. */
export const MAX_APPROVE = 200;

/** Select all: ticked when every entry it covers is, half when some are. */
export function SelectAll({ ids, selected, onChange, label, visibleLabel, testId }: {
  ids: string[];
  selected: ReadonlySet<string>;
  onChange: (ids: string[], on: boolean) => void;
  label: string;
  visibleLabel?: boolean;
  testId: string;
}) {
  const count = ids.filter((id) => selected.has(id)).length;
  const all = count === ids.length;
  return (
    <label className="inline-flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={all}
        ref={(el) => { if (el) el.indeterminate = count > 0 && !all; }}
        onChange={() => onChange(ids, !all)}
        aria-label={visibleLabel ? undefined : label}
        data-testid={testId}
      />
      {visibleLabel && label}
    </label>
  );
}

/** What came of an approval; undefined when nothing was sent. */
export type ApproveOutcome = 'done' | 'notKnown' | 'failed' | undefined;

/** Approve or unapprove entries, and say what came of it. The ref makes two quick presses one request. */
export function useApproveEntries(): (ids: string[], approve: boolean) => Promise<ApproveOutcome> {
  const { t } = useTranslation('common');
  const approving = useRef(false);
  return useCallback(async (ids, approve) => {
    if (ids.length === 0 || ids.length > MAX_APPROVE || approving.current) return undefined;
    approving.current = true;
    const outcome = watchOutcome();
    try {
      const result = await runAction<{ updated: number; skipped: number; skippedReasons: Record<string, number>; total: number }>({
        request: () => fetchWithAuth('/time-entries/bulk-approve', {
          method: 'POST',
          body: JSON.stringify({ ids, approve }),
        }),
        errorFallback: t('longTail.time.TimesheetPage.errors.bulkApprovalFailed'),
        parseSuccess: (data) => {
          const d = data as { data: { updated: number; skipped: number; skippedReasons: Record<string, number>; total: number } };
          return d.data;
        },
        friendly: (code) => (FRIENDLY[code] ? t(/* i18n-dynamic */ `longTail.time.TimesheetPage.${FRIENDLY[code]}`) : undefined),
        suppressErrorToast: outcome.suppressErrorToast,
      });
      if (result.skipped > 0) {
        const reasons = Object.entries(result.skippedReasons ?? {})
          .map(([code, count]) => t(/* i18n-dynamic */ `longTail.time.TimesheetPage.${SKIP_REASONS[code] ?? 'skipped.other'}`, { count }))
          .join(', ');
        showToast({ type: 'warning', message: t('longTail.time.TimesheetPage.toasts.bulkSkipped', { updated: result.updated, skipped: result.skipped, reasons }) });
      } else {
        showToast({
          type: 'success',
          message: approve
            ? t('longTail.time.TimesheetPage.toasts.bulkApproved', { count: result.updated })
            : t('longTail.time.TimesheetPage.toasts.bulkUnapproved', { count: result.updated }),
        });
      }
      return 'done';
    } catch (err) {
      if (outcome.saidNotKnown()) return 'notKnown';
      handleActionError(err, t('longTail.time.TimesheetPage.errors.bulkApprovalFailed'));
      return 'failed';
    } finally {
      approving.current = false;
    }
  }, [t]);
}

export interface Technician {
  id: string;
  name: string;
  email: string;
}

/** The people whose time can be looked at. */
export function useTechnicians(): { users: Technician[]; usersFailed: boolean; loadUsers: () => Promise<void> } {
  const [users, setUsers] = useState<Technician[]>([]);
  const [usersFailed, setUsersFailed] = useState(false);
  const loadUsers = useCallback(async () => {
    try {
      const body = await readBody<{ data?: Technician[] } | Technician[]>(await fetchWithAuth('/users'));
      setUsers(Array.isArray(body) ? body : body.data ?? []);
      setUsersFailed(false);
    } catch (err) {
      const error = loadErrorFromThrown(err);
      // A role that may not list the users has no choice of technician: nothing to say.
      setUsersFailed(error !== null && error.kind !== 'forbidden');
    }
  }, []);
  useEffect(() => { void loadUsers(); }, [loadUsers]);
  return { users, usersFailed, loadUsers };
}
