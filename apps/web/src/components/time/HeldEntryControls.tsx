import { useEffect, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '../../lib/permissions';
import { runAction, handleActionError } from '../../lib/runAction';
import { approvalFriendly, type ApprovalRequest } from '../../lib/ticketApproval';
import { broadcastBillingChanged, onBillingChanged } from '../../lib/timerActions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { CHIP_TONE } from '../shared/chipTones';

/** True for time held until the customer approves it (#8196). */
export const isAwaitingApproval = (e: { billingStatus?: string | null }) => e.billingStatus === 'awaiting_approval';

export function AwaitingApprovalChip({ entryId, className = '' }: { entryId: string; className?: string }) {
  const { t } = useTranslation('tickets');
  return (
    <span
      className={`rounded-full border px-1.5 py-0.5 text-xs font-medium ${CHIP_TONE.warning} ${className}`}
      data-testid={`time-entry-awaiting-approval-${entryId}`}
    >
      {t('ticketApproval.held.chip')}
    </span>
  );
}

export interface HeldEntry {
  id: string;
  ticketId?: string | null;
  /** The request the time waits for; absent on an older API. */
  approvalRequestId?: string | null;
}

type RequestState = Pick<ApprovalRequest, 'id' | 'status'>;

/** The reads of this tick: a ticket's held entries ask for the same answer together. */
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
 * Whether held time can be written off: not while the customer may still
 * answer its request, nor before that is known. Where the request cannot be
 * read it stays offered, because the server decides and says why it refuses.
 */
function useCanWriteOff({ ticketId, approvalRequestId }: HeldEntry, allowed: boolean): boolean {
  const key = allowed && ticketId && approvalRequestId ? `${ticketId}/${approvalRequestId}` : null;
  const [known, setKnown] = useState<{ key: string; open: boolean } | null>(null);
  useEffect(() => {
    if (key === null) return undefined;
    let newest = 0;
    const read = () => {
      const mine = ++newest;
      void readRequests(ticketId!).then((requests) => {
        if (mine !== newest) return;
        const status = requests?.find((r) => r.id === approvalRequestId)?.status;
        setKnown((prev) => (requests === null && prev?.key === key ? prev : { key, open: status === 'pending' }));
      });
    };
    read();
    const off = onBillingChanged(read);
    return () => { newest = -1; off(); };
  }, [key, ticketId, approvalRequestId]);
  return allowed && (key === null || (known?.key === key && !known.open));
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
