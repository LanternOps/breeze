import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../stores/auth';
import { useIsOrganizationScope } from './partnerOnlyFeatures';
import { formatMinutes } from './timeFormat';
import { formatMoney } from '../components/billing/shared/format';
import { broadcastBillingChanged, onBillingChanged, onTimerChanged } from './timerActions';
import { useReadOnReturn } from '../hooks/useReadOnReturn';

/** Customer work approval (#8196): shapes of GET /tickets/:id/approval-summary. */
export type Effective<T> = { value: T; source: 'org' | 'partner' | 'default' };
export type ApprovalTrigger = 'budget' | 'after_hours';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
export type DecisionMethod = 'verbal' | 'email' | 'signed_document' | 'other';

export interface ApprovalRequest {
  id: string;
  ticketId: string;
  orgId: string;
  trigger: ApprovalTrigger;
  origin: 'auto' | 'staff';
  status: ApprovalStatus;
  revision: number;
  enforcement: 'soft' | 'hard';
  requestedAt: string;
  expiresAt: string;
  message: string | null;
  requestedExtensionMinutes: number | null;
  requestedExtensionAmount: string | null;
  currencyCode: string | null;
  coverageStartsAt: string | null;
  coverageEndsAt: string | null;
  approverEmails: string[];
  notifyEmails: string[];
  decidedAt: string | null;
  decisionOrigin: 'customer' | 'on_behalf' | null;
  signerName: string | null;
  signerEmail: string | null;
  decisionMethod: DecisionMethod | null;
  decisionReference: string | null;
  decisionNote: string | null;
  decidedRevision: number | null;
  approvedExtensionMinutes: number | null;
  approvedExtensionAmount: string | null;
  heldEntryCount: number;
  requestedByUserName: string | null;
  decidedByUserName: string | null;
}

export interface ApprovalSummary {
  policy: {
    enabled: Effective<boolean>;
    budgetTrigger: Effective<boolean>;
    afterHoursTrigger: Effective<boolean>;
    enforcement: Effective<'soft' | 'hard'>;
    requestTtlHours: Effective<number>;
  };
  budget: { minutes: number | null; amount: string | null; currency: string | null };
  consumed: { minutes: number; amount: string | null };
  held: { minutes: number; amount: string | null; entryCount: number; unpricedEntryCount: number };
  approvedExtensions: { minutes: number; amount: string | null };
  ceiling: { minutes: number | null; amount: string | null };
  requests: ApprovalRequest[];
}

type TFn = (key: string, options?: Record<string, unknown>) => string;

/** 409 codes the approval endpoints (and the writers they gate) can answer. */
const ERROR_KEYS: Record<string, string> = {
  REQUEST_NOT_PENDING: 'requestNotPending',
  REQUEST_CHANGED: 'requestChanged',
  REQUEST_EXPIRED: 'requestExpired',
  REQUEST_ALREADY_PENDING: 'requestAlreadyPending',
  REQUEST_NOT_REASKABLE: 'requestNotReaskable',
  NOTHING_HELD: 'nothingHeld',
  APPROVALS_DISABLED: 'approvalsDisabled',
  ENTRY_NOT_RESOLVABLE: 'entryNotResolvable',
  APPROVAL_REQUEST_PENDING: 'approvalRequestPending',
  SOURCE_AWAITING_APPROVAL: 'sourceAwaitingApproval',
  APPROVAL_REQUIRED: 'approvalRequired',
};

/**
 * runAction `friendly` factory: localized copy for the approval 409 codes. The
 * server's English message is only the fallback when a code is not ours.
 * Keys are namespace-prefixed (`tickets:`), so any translator works.
 */
export function approvalFriendly(t: TFn): (code: string) => string | undefined {
  return (code) => {
    const key = ERROR_KEYS[code];
    return key ? t(/* i18n-dynamic */ `tickets:ticketApproval.errors.${key}`) : undefined;
  };
}

/** Fired after any approval mutation; the summary hook and time lists reload. */
export function notifyApprovalChanged(): void {
  broadcastBillingChanged();
}

type SummaryAnswer = { status: number; data: ApprovalSummary | null };
/** By ticket: the reads of this tick, and those of a return to the window that have no answer yet. */
const readsOfTick = new Map<string, Promise<SummaryAnswer>>();
const readsOfReturn = new Map<string, Promise<SummaryAnswer>>();

/**
 * Reads the approvals of a ticket, once for all who ask in the same tick: the
 * rail, and each held entry with its chip and Write off. `onReturn`: the person
 * came back to the window, which the browser can say twice (visible, then
 * focused): that is one read. Rejects when no answer came.
 */
export function readApprovalSummary(ticketId: string, { onReturn = false } = {}): Promise<SummaryAnswer> {
  const shared = readsOfTick.get(ticketId) ?? (onReturn ? readsOfReturn.get(ticketId) : undefined);
  if (shared) return shared;
  const read = (async () => {
    const res = await fetchWithAuth(`/tickets/${encodeURIComponent(ticketId)}/approval-summary`);
    const body = res.ok ? ((await res.json().catch(() => null)) as { data?: ApprovalSummary } | null) : null;
    return { status: res.status, data: body?.data ?? null };
  })();
  readsOfTick.set(ticketId, read);
  setTimeout(() => { if (readsOfTick.get(ticketId) === read) readsOfTick.delete(ticketId); }, 0);
  if (onReturn) {
    readsOfReturn.set(ticketId, read);
    const ended = () => { if (readsOfReturn.get(ticketId) === read) readsOfReturn.delete(ticketId); };
    read.then(ended, ended);
  }
  return read;
}

/**
 * Loads the approval summary and keeps it fresh: reloads on ticket switch, on
 * the shared billing / timer change events, and when the person comes back to
 * the window, since the customer answers elsewhere. Only a 403/404 (org-scope caller, or
 * the feature off) resolves to `summary: null`; any other failure keeps the
 * previous summary and sets `error` so the rail can offer a retry.
 */
export function useTicketApprovalSummary(ticketId: string): {
  summary: ApprovalSummary | null;
  loading: boolean;
  /** True when the last load failed for a reason other than 403/404. The previous summary is kept. */
  error: boolean;
  reload: () => Promise<void>;
} {
  // approval-summary is partner-only on the API; an organization-scope token
  // resolves straight to "not applicable" without asking (#13578).
  const orgScope = useIsOrganizationScope();
  const [summary, setSummary] = useState<ApprovalSummary | null>(null);
  const [loading, setLoading] = useState(!orgScope);
  const [error, setError] = useState(false);
  const latest = useRef(ticketId);
  latest.current = ticketId;
  // The number of the newest read, and of the newest one that was shown.
  const asked = useRef(0);
  const shown = useRef(0);
  /** When the newest read was answered; 0 while it was not. */
  const readAt = useRef(0);

  const read = useCallback(async (onReturn: boolean) => {
    if (orgScope) return;
    const requested = ticketId;
    const mine = ++asked.current;
    // If this read fails, the next return to the window reads at once.
    if (!onReturn) readAt.current = 0;
    const answered = () => {
      shown.current = mine;
      if (mine === asked.current) readAt.current = Date.now();
    };
    // An answer for the previously selected ticket, or an older one that comes late.
    const isPast = () => requested !== latest.current || mine < shown.current;
    try {
      const res = await readApprovalSummary(ticketId, { onReturn });
      if (isPast()) return;
      if (res.status === 403 || res.status === 404) {
        // Not applicable (org-scope caller, or the feature is off): render nothing.
        answered();
        setSummary(null);
        setError(false);
        return;
      }
      if (!res.data) throw new Error(`approval-summary failed (${res.status})`);
      answered();
      setSummary(res.data);
      setError(false);
    } catch (err) {
      console.warn('[ticketApproval] summary load failed', err);
      // Keep whatever we already have; a transient failure must not wipe the cards.
      // Nobody asked for the read of a return: it fails without a word.
      if (!onReturn && !isPast()) setError(true);
    } finally {
      if (requested === latest.current) setLoading(false);
    }
  }, [ticketId, orgScope]);
  const reload = useCallback(() => read(false), [read]);
  useReadOnReturn(() => read(true), readAt);

  useEffect(() => {
    setSummary(null);
    setError(false);
    setLoading(!orgScope);
    if (orgScope) return;
    void reload();
    const offBilling = onBillingChanged(() => void reload());
    const offTimer = onTimerChanged(() => void reload());
    return () => { offBilling(); offTimer(); };
  }, [reload, orgScope]);

  return { summary, loading, error, reload };
}

/** "1h + €150.00" for a request's ask; empty string when it asks for neither. */
export function formatApprovalAsk(
  r: Pick<ApprovalRequest, 'requestedExtensionMinutes' | 'requestedExtensionAmount' | 'currencyCode'>,
): string {
  const parts: string[] = [];
  if (r.requestedExtensionMinutes) parts.push(formatMinutes(r.requestedExtensionMinutes));
  if (r.requestedExtensionAmount) {
    parts.push(r.currencyCode ? formatMoney(r.requestedExtensionAmount, r.currencyCode) : r.requestedExtensionAmount);
  }
  return parts.join(' + ');
}
