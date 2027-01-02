import { useEffect, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';
import { runAction, handleActionError } from '../../lib/runAction';
import { approvalFriendly, type ApprovalRequest, type ApprovalStatus } from '../../lib/ticketApproval';
import { broadcastBillingChanged, onBillingChanged, onTimerChanged } from '../../lib/timerActions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { CHIP_TONE } from '../shared/chipTones';

/** True for time held until the customer approves it (#8196). */
export const isAwaitingApproval = (e: { billingStatus?: string | null }) => e.billingStatus === 'awaiting_approval';

export interface HeldEntry {
  id: string;
  ticketId?: string | null;
  /** The request the time waits for; absent on an older API. */
  approvalRequestId?: string | null;
}

type RequestState = Pick<ApprovalRequest, 'id' | 'status'>;

/** The reads of this tick: a ticket's held entries, each with its chip and Write off, ask for the same answer together. */
const readsOfTick = new Map<string, Promise<RequestState[] | null>>();

/** The approval requests of a ticket, or null when they could not be read. */
function readRequests(ticketId: string): Promise<RequestState[] | null> {
  const shared = readsOfTick.get(ticketId);
  if (shared) return shared;
  const read = (async () => {
    try {
      const res = await fetchWithAuth(`/tickets/${encodeURIComponent(ticketId)}/approval-summary`);
      const body = res.ok ? ((await res.json()) as { data?: { requests?: RequestState[] } }) : null;
      return Array.isArray(body?.data?.requests) ? body.data.requests : null;
    } catch {
      return null;
    }
  })();
  readsOfTick.set(ticketId, read);
  setTimeout(() => { if (readsOfTick.get(ticketId) === read) readsOfTick.delete(ticketId); }, 0);
  return read;
}

/**
 * The request that held time waits for. `named`: the entry says which one it
 * is. `read`: a read has ended; its `status` is missing when the answer did
 * not have the request, or there was no answer.
 */
function useRequestOf({ ticketId, approvalRequestId }: HeldEntry): { named: boolean; read: boolean; status?: ApprovalStatus } {
  const key = ticketId && approvalRequestId ? `${ticketId}/${approvalRequestId}` : null;
  const [known, setKnown] = useState<{ key: string; status?: ApprovalStatus } | null>(null);
  useEffect(() => {
    if (key === null) return undefined;
    let newest = 0;
    const read = () => {
      const mine = ++newest;
      void readRequests(ticketId!).then((requests) => {
        if (mine !== newest) return;
        const status = requests?.find((r) => r.id === approvalRequestId)?.status;
        setKnown((prev) => (requests === null && prev?.key === key ? prev : { key, status }));
      });
    };
    read();
    // The approvals of the ticket are read again on the same two.
    const offs = [onBillingChanged(read), onTimerChanged(read)];
    return () => { newest = -1; offs.forEach((off) => off()); };
  }, [key, ticketId, approvalRequestId]);
  const read = key !== null && known?.key === key;
  return { named: key !== null, read, status: read ? known.status : undefined };
}

/** The words for a request that ended without a yes; every other one is still waited for, as far as is known. */
const ENDED_WORDS: Partial<Record<ApprovalStatus, string>> = { denied: 'declined', expired: 'expired', cancelled: 'withdrawn' };

/** Held time: it waits for the customer, or how its request ended. */
export function AwaitingApprovalChip({ entry, className = '' }: { entry: HeldEntry; className?: string }) {
  const { t } = useTranslation('tickets');
  const { status } = useRequestOf(entry);
  const ended = status && ENDED_WORDS[status];
  return (
    <span
      className={`rounded-full border px-1.5 py-0.5 text-xs font-medium ${ended ? CHIP_TONE.neutral : CHIP_TONE.warning} ${className}`}
      data-testid={`time-entry-awaiting-approval-${entry.id}`}
    >
      {ended ? t(/* i18n-dynamic */ `ticketApproval.held.${ended}`) : t('ticketApproval.held.chip')}
    </span>
  );
}

/**
 * Whether held time can be written off: not while the customer may still
 * answer its request, nor before that is known. Where the request cannot be
 * read it stays offered, because the server decides and says why it refuses.
 * It reads without the right, too: the chip beside it does, and permissions that
 * come after the rows would make it a second request.
 */
function useCanWriteOff(entry: HeldEntry, allowed: boolean): boolean {
  const { named, read, status } = useRequestOf(entry);
  return allowed && (!named || (read && status !== 'pending'));
}

/**
 * Write off a held entry (time_entries:manage_billing): marks it no charge.
 * Renders nothing without the permission, and nothing while the customer has
 * not answered: the server only allows it once the entry's request was denied,
 * expired or cancelled (409 ENTRY_NOT_RESOLVABLE).
 */
export function WriteOffHeldButton({ entry, onDone, className = '' }: { entry: HeldEntry; onDone?: () => void; className?: string }) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const entryId = entry.id;
  const offered = useCanWriteOff(entry, can('time_entries', 'manage_billing'));
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!offered) return null;

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/time-entries/${encodeURIComponent(entryId)}/write-off-held`, { method: 'POST' }),
        errorFallback: t('ticketApproval.held.writeOffFailed'),
        successMessage: t('ticketApproval.held.writtenOff'),
        friendly: approvalFriendly(t),
      });
      setOpen(false);
      broadcastBillingChanged();
      onDone?.();
    } catch (err) {
      handleActionError(err, t('ticketApproval.held.writeOffFailed'));
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`rounded-md border px-2 py-1 text-xs hover:bg-muted ${className}`}
        data-testid={`time-entry-write-off-${entryId}`}
      >
        {t('ticketApproval.held.writeOff')}
      </button>
      <ConfirmDialog
        open={open}
        onClose={() => { if (!busy) setOpen(false); }}
        onConfirm={() => void confirm()}
        title={t('ticketApproval.held.writeOffTitle')}
        message={t('ticketApproval.held.writeOffMessage')}
        confirmLabel={t('ticketApproval.held.writeOff')}
        variant="warning"
        isLoading={busy}
        confirmTestId={`time-entry-write-off-confirm-${entryId}`}
        dialogTestId={`time-entry-write-off-dialog-${entryId}`}
      />
    </>
  );
}
