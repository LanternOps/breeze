import { useEffect, useRef, useState } from 'react';
import { portalApi, type ApiResponse, type PortalApproval, type PortalApprovalDecisionResult } from '@/lib/api';
import { approvalAskSentence, approvalSnapshotLine } from '@/lib/approvalText';
import { runAction } from '@/lib/runAction';
import { formatDateTime } from '@/lib/utils';
import { cn } from '@/lib/utils';
import { BTN_DANGER, BTN_PRIMARY, BTN_SECONDARY, INPUT, Notice } from './ui';

export const REQUEST_CHANGED_TEXT = 'This request was updated, please review again';

const ERROR_TEXT_BY_CODE: Record<string, string> = {
  REQUEST_CHANGED: REQUEST_CHANGED_TEXT,
  REQUEST_NOT_PENDING: 'This request has already been decided, possibly by your earlier attempt. Check its status below.',
  REQUEST_EXPIRED: 'This request has expired. Contact your service provider.',
};

/** Codes after which what the customer is looking at is stale: refetch. */
const RELOAD_CODES = new Set(['REQUEST_CHANGED', 'REQUEST_NOT_PENDING', 'REQUEST_EXPIRED']);

type Decision = 'approve' | 'deny';

/** "in 3 days", counted in the reader's own calendar days. */
function daysUntil(deadline: Date, now: Date): string {
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((day(deadline) - day(now)) / 86_400_000);
  if (days <= 0) return 'today';
  return days === 1 ? 'tomorrow' : `in ${days} days`;
}

const hasExpired = (approval: PortalApproval) => Date.parse(approval.expiresAt) <= Date.now();

/** Until when a pending request can be decided: the date, and how far off it is. */
function deadlineText(approval: PortalApproval): string | null {
  const deadline = new Date(approval.expiresAt);
  if (approval.status !== 'pending' || Number.isNaN(deadline.getTime())) return null;
  const date = formatDateTime(deadline, undefined, true);
  if (hasExpired(approval)) {
    // The server decides what is too late; without the form, readOnlyText says it.
    return approval.canDecide ? `The time to decide ran out on ${date}.` : null;
  }
  const words = daysUntil(deadline, new Date());
  return approval.canDecide
    ? `Please decide by ${date} (${words}).`
    : `A decision is needed by ${date} (${words}).`;
}

/**
 * What an approval did, and no more than that: the work may be done already, or
 * part of it may be held again on a new request. The amount is an upper limit,
 * and a request without one can cost money too, so every answer names the invoice.
 */
function approvedText({ stillHeldEntryCount }: PortalApprovalDecisionResult): string {
  const saved = stillHeldEntryCount > 0
    ? 'Your approval is saved. Part of this work needs another approval.'
    : 'Thank you. Your approval is saved and your IT team can see it.';
  return `${saved} Any cost appears on your invoice.`;
}

/** Status copy for a viewer who cannot decide (notify-only, or already settled). */
function readOnlyText(approval: PortalApproval): string {
  const when = approval.decidedAt ? ` on ${formatDateTime(approval.decidedAt)}` : '';
  switch (approval.status) {
    case 'pending':
      if (hasExpired(approval)) return 'This request has expired. Contact your service provider.';
      return approval.role === 'notify'
        ? 'Waiting for your billing contact to decide'
        : 'No action is needed from you right now.';
    case 'approved':
      return `This request was approved${when}.`;
    case 'denied':
      return `This request was declined${when}.`;
    case 'expired':
      return 'This request has expired. Contact your service provider.';
    case 'cancelled':
      return 'This request was cancelled.';
  }
}

interface ApprovalDecisionPanelProps {
  approval: PortalApproval;
  /** Refetch the requests. Called after a decision and whenever the request on
   *  screen turned out to be stale. */
  onChanged: () => void | Promise<void>;
}

/**
 * The customer's decision on a work-approval request. It posts the revision it
 * rendered, so if staff edited the request in the meantime the API refuses with
 * REQUEST_CHANGED and the customer re-reads before signing off on something
 * they never saw.
 *
 * Either answer is a second, confirmed step, like declining in SignaturePanel:
 * approving commits money, so one press never sends it.
 */
export function ApprovalDecisionPanel({ approval, onChanged }: ApprovalDecisionPanelProps) {
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [decided, setDecided] = useState(false);

  // The answer waiting for its second press, tied to the revision it was asked
  // about: once the request changes, the question is no longer the same one.
  const [asked, setAsked] = useState<{ kind: Decision; revision: number } | null>(null);
  // The answer they stepped back from, so the focus returns to its button.
  const [backFrom, setBackFrom] = useState<Decision | null>(null);
  const confirming = asked?.revision === approval.revision ? asked.kind : null;

  // The pressed button is disabled while sending and leaves with the form, and
  // the reload can move this row in the list. Each can drop the focus to the
  // top of the page; the answer takes it then.
  const outcomeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (message && (!active || active === document.body)) outcomeRef.current?.focus();
  }, [message, approval.status]);

  const deadline = deadlineText(approval);
  const snapshot = approvalSnapshotLine(approval.snapshot, approval.ask.currencyCode);
  const trimmedName = name.trim();
  const canSubmit = trimmedName.length > 0 && !busy;
  const showForm = approval.canDecide && !decided;

  const ask = (kind: Decision) => {
    if (!canSubmit) return;
    setMessage(null);
    setAsked({ kind, revision: approval.revision });
  };

  const goBack = (kind: Decision) => {
    setBackFrom(kind);
    setAsked(null);
  };

  const decide = async (kind: Decision) => {
    if (!canSubmit) return;
    setBusy(true);
    setMessage(null);
    const trimmedNote = note.trim();
    const body = {
      revision: approval.revision,
      signerName: trimmedName,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    };
    let failure: ApiResponse<unknown> | null = null;
    const result = await runAction<{ data: PortalApprovalDecisionResult }>({
      request: async () => {
        const response =
          kind === 'approve'
            ? await portalApi.approveApproval(approval.id, body)
            : await portalApi.denyApproval(approval.id, body);
        if (response.error || (response.statusCode ?? 200) >= 400) failure = response;
        return response;
      },
      // Failure copy is chosen below from the error code.
      onOutcome: () => {},
      successMessage: '',
      errorFallback: 'We could not record your decision. Please try again.',
    });
    setBusy(false);

    if (result) {
      setDecided(true);
      setMessage({
        text: kind === 'approve' ? approvedText(result.data) : 'You declined this request. Your IT team can see your answer.',
        error: false,
      });
      await onChanged();
      return;
    }

    const failed = failure as ApiResponse<unknown> | null;
    const code = failed?.code;
    setMessage({
      text:
        (code && ERROR_TEXT_BY_CODE[code]) ||
        failed?.error ||
        'We could not record your decision. Please try again.',
      error: true,
    });
    if (code && RELOAD_CODES.has(code)) {
      goBack(kind);
      await onChanged();
    }
  };

  return (
    <section
      className="rounded-xl border bg-card p-5 sm:p-6"
      data-testid="approval-panel"
      aria-label={`Approval request for ticket ${approval.ticketNumber}`}
    >
      <h3 className="text-sm font-semibold text-foreground">{approvalAskSentence(approval)}</h3>
      <p className="mt-1 text-xs text-muted-foreground">{approval.ticketSubject}</p>
      {deadline && !decided && (
        <p className="mt-3 text-sm font-medium text-foreground" data-testid="approval-deadline">
          {deadline}
        </p>
      )}
      {snapshot && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="approval-snapshot">
          {snapshot}
        </p>
      )}
      {approval.message && (
        <blockquote
          className="mt-4 whitespace-pre-wrap border-l-2 border-border pl-4 text-sm leading-relaxed text-foreground"
          data-testid="approval-message"
        >
          {approval.message}
        </blockquote>
      )}

      {message && (
        <div ref={outcomeRef} tabIndex={-1} className="mt-4 rounded-lg focus:outline-none">
          <Notice tone={message.error ? 'destructive' : 'success'} data-testid="approval-outcome">
            {message.text}
          </Notice>
        </div>
      )}

      {showForm ? (
        <form
          className="mt-5 space-y-4"
          onSubmit={(e) => e.preventDefault()}
          data-testid="approval-form"
        >
          <div>
            <label htmlFor="approval-signer" className="text-xs font-medium text-foreground">
              Type your full name
            </label>
            <input
              id="approval-signer"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={busy || confirming !== null}
              autoComplete="name"
              placeholder="Your full name"
              className={cn(INPUT)}
            />
          </div>
          <div>
            <label htmlFor="approval-note" className="text-xs font-medium text-foreground">
              Note (optional)
            </label>
            <textarea
              id="approval-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              disabled={busy || confirming !== null}
              rows={3}
              maxLength={2000}
              className={cn(INPUT)}
            />
          </div>
          {confirming ? (
            <div
              role="group"
              aria-labelledby="approval-confirm-title"
              aria-describedby="approval-confirm-text"
              className={cn(
                'rounded-lg border p-4',
                confirming === 'approve' ? 'border-border bg-muted/20' : 'border-destructive/30 bg-destructive/10'
              )}
              data-testid="approval-confirm"
            >
              <h4
                id="approval-confirm-title"
                className={cn('text-sm font-semibold', confirming === 'approve' ? 'text-foreground' : 'text-destructive-on-tint')}
              >
                {confirming === 'approve' ? 'Approve this work?' : 'Decline this request?'}
              </h4>
              <div id="approval-confirm-text" className="mt-1 space-y-1 text-sm leading-relaxed text-foreground">
                <p>{confirming === 'deny' && 'The request was: '}{approvalAskSentence(approval)}.</p>
                <p className="text-muted-foreground">
                  {confirming === 'approve' ? 'You approve this as ' : 'You decline this as '}
                  <span className="font-medium text-foreground [overflow-wrap:anywhere]">{trimmedName}</span>.
                </p>
              </div>
              <div className="mt-3 flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={() => void decide(confirming)}
                  disabled={busy}
                  className={confirming === 'approve' ? BTN_PRIMARY : BTN_DANGER}
                >
                  {busy ? 'Sending' : confirming === 'approve' ? 'Yes, approve' : 'Yes, decline'}
                </button>
                <button
                  type="button"
                  onClick={() => goBack(confirming)}
                  disabled={busy}
                  // The safe answer has the focus, as in SignaturePanel: a second
                  // Enter steps back instead of spending money.
                  autoFocus
                  className={BTN_SECONDARY}
                >
                  Go back
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => ask('approve')}
                disabled={!canSubmit}
                autoFocus={backFrom === 'approve'}
                className={BTN_PRIMARY}
              >
                Approve
              </button>
              <button
                type="button"
                onClick={() => ask('deny')}
                disabled={!canSubmit}
                autoFocus={backFrom === 'deny'}
                className={BTN_SECONDARY}
              >
                Decline
              </button>
            </div>
          )}
        </form>
      ) : (
        !decided && (
          <p className="mt-4 text-sm font-medium text-foreground" data-testid="approval-status-text">
            {readOnlyText(approval)}
          </p>
        )
      )}
    </section>
  );
}

export default ApprovalDecisionPanel;
