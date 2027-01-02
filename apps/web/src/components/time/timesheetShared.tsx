// What the views of the timesheet share: an entry, its name and figures, the
// technicians, and approving.
import { useCallback, useEffect, useRef, useState } from 'react';
import { billedLaborMinutes } from '@breeze/shared';
import { shownHours } from './laborBreakdown';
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
import { CHIP_TONE } from '../shared/chipTones';

type Translate = (key: string, options?: Record<string, unknown>) => string;

export interface TsEntry extends BillingOutcomeStamp {
  /** The rate, the minimum, or whether it is billed was set on this entry and not taken from the customer's billing profile. */
  billingOverridden?: boolean;
  /** The customer approval that held time waits for; absent on an older API. */
  approvalRequestId?: string | null;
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
  const worked = shownHours(durationMinutes ?? 0);
  const billed = shownHours(billedLaborMinutes({ billableMinutes, durationMinutes }));
  if (worked === billed) return null;
  return t('longTail.time.TimesheetPage.billedVsWorked', { worked, billed });
}

/** Marks an entry whose billing somebody set by hand: a new rate of the customer does not change it. */
export function BillingByHandMark({ entry, className = '' }: { entry: TsEntry; className?: string }) {
  const { t } = useTranslation('common');
  if (!entry.billingOverridden) return null;
  return (
    <span data-testid={`time-entry-billing-by-hand-${entry.id}`} className={`w-fit rounded-full border px-2 py-0.5 text-xs ${CHIP_TONE.neutral} ${className}`}>
      {t('tickets:billingOutcome.setByHand')}
    </span>
  );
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

// What an answer adds to an entry to name it: another ticket subject or person's name is not another entry.
const NAMES: ReadonlySet<string> = new Set(['ticketNumber', 'ticketSubject', 'userName', 'orgName', 'workType']);

/** Whether two reads of an entry say the same about it. */
export function isSameEntry(a: TsEntry, b: TsEntry): boolean {
  const [one, other] = [a, b] as unknown as Array<Record<string, unknown>>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .every((key) => NAMES.has(key) || JSON.stringify(one![key] ?? null) === JSON.stringify(other![key] ?? null));
}

/** The API lists at most this many entries in one answer. */
const READ_SIZE = 200;

/**
 * The entries that are still as they were read, and not approved. The API
 * reads no entries by their ids: they are found between the first and the last
 * start of the chosen ones.
 */
async function stillAsRead(entries: readonly TsEntry[]): Promise<TsEntry[]> {
  const starts = entries.map((e) => new Date(e.startedAt).getTime());
  const people = new Set(entries.map((e) => e.userId));
  const params = new URLSearchParams({
    approved: 'false',
    from: new Date(Math.min(...starts)).toISOString(),
    to: new Date(Math.max(...starts) + 1).toISOString(),
  });
  const [person] = people;
  if (people.size === 1 && person) params.set('userId', person);
  const wanted = new Set(entries.map((e) => e.id));
  const found = new Map<string, TsEntry>();
  for (let offset = 0, total = 1; offset < total && found.size < wanted.size;) {
    params.set('limit', String(READ_SIZE));
    params.set('offset', String(offset));
    // As the lists of this page: of every organization.
    const { data, total: all } = await readBody<{ data?: TsEntry[]; total?: number }>(
      await fetchWithAuth(`/time-entries?${params}`, { skipOrgIdInjection: true }),
    );
    if (!Array.isArray(data) || typeof all !== 'number') throw new Error('An answer without entries or their number');
    for (const entry of data) if (wanted.has(entry.id)) found.set(entry.id, entry);
    if (data.length === 0) break;
    offset += data.length;
    total = all;
  }
  return entries.filter((entry) => {
    const now = found.get(entry.id);
    return now !== undefined && !now.isApproved && isSameEntry(entry, now);
  });
}

/** This many entries are named in a message; the others are counted. */
const NAMED = 5;

// Why entries were left out of an approval; any other code is "could not be changed".
const SKIP_REASONS: Record<string, string> = {
  ENTRY_RUNNING: 'skipped.running',
  ENTRY_NOT_FOUND: 'skipped.notFound',
};

/** The most entries the API approves in one request. */
export const MAX_APPROVE = 200;

/** What came of an approval; undefined when nothing was sent. */
export type ApproveOutcome = 'done' | 'notKnown' | 'failed' | undefined;

/**
 * Approve or unapprove entries, and say what came of it. What is approved is
 * what the person read: the entries are read again first, and those that are
 * another by now are left out and named. The ref makes two quick presses one request.
 */
export function useApproveEntries(): (entries: readonly TsEntry[], approve: boolean) => Promise<ApproveOutcome> {
  const { t } = useTranslation('common');
  const approving = useRef(false);
  return useCallback(async (entries, approve) => {
    if (entries.length === 0 || entries.length > MAX_APPROVE || approving.current) return undefined;
    approving.current = true;
    const outcome = watchOutcome();
    try {
      let ids = entries.map((e) => e.id);
      if (approve) {
        try {
          const same = new Set((await stillAsRead(entries)).map((e) => e.id));
          ids = ids.filter((id) => same.has(id));
        } catch (err) {
          // Null: the session ended, and the way to the login page takes over.
          if (loadErrorFromThrown(err) !== null) showToast({ type: 'error', message: t('longTail.time.TimesheetPage.errors.approvalCheckFailed') });
          return 'failed';
        }
        const leftOut = entries.filter((e) => !ids.includes(e.id));
        if (leftOut.length > 0) {
          const names = leftOut.slice(0, NAMED).map((e) => entryName(t, e)).join('; ');
          const more = leftOut.length - NAMED;
          showToast({
            type: 'warning',
            message: t('longTail.time.TimesheetPage.toasts.leftOut', {
              count: leftOut.length,
              entries: more > 0 ? t('longTail.time.TimesheetPage.toasts.andMore', { entries: names, count: more }) : names,
            }),
            duration: 12_000,
          });
        }
        if (ids.length === 0) return 'done';
      }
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
