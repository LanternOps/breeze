import { useEffect, useRef, useState } from 'react';
import { CheckCircle, Clock, Download, Loader2, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AiAgentRunStatus, AiApprovalScope } from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { CeremonyError, decideIntentApproval, isNoApproverDeviceError, isTargetRemovedRefusal } from '@/lib/intentApprovals';
import { approvalReauthModes } from '@/lib/approvalReauth';
import { ActionError } from '@/lib/runAction';
import { showToast } from '@/components/shared/Toast';
import MaturityBadge from '@/components/shared/MaturityBadge';
import { downloadArtifact } from '@/lib/downloadArtifact';
import { formatCurrency } from '@/lib/i18n/format';
import { formatBytes } from '@/lib/utils';
import type { ChatRunProgressEntry, ChatRunState } from '@/stores/processStreamEvent';
import { ApprovalReauthEntry } from '../approvals/ApprovalReauthField';
import { useApprovalReauth } from '../approvals/useApprovalReauth';
import { useKeptFocus } from '../backup/useKeptFocus';
import { borrow } from '../shared/states/StateRegion';

/** Poll cadence, matching the run detail page's DETAIL_POLL_INTERVAL_MS. */
const POLL_INTERVAL_MS = 5_000;
/**
 * The settled cost and files of a run that finished live come from ONE extra
 * poll. If that read fails (or still sees the run in progress) it is retried
 * this many times, this far apart, then the card stops polling (#12137).
 */
const SETTLING_POLL_RETRIES = 2;
/**
 * #11965: extra polls for a parked run whose steps are all final. The server
 * settles a troubleshooting run to `completed` a few seconds after its last
 * step ends (intent outbox, then the release job); other profiles never
 * settle, so the grace is bounded.
 */
const SETTLE_GRACE_POLLS = 4;
const SETTLING_POLL_RETRY_MS = 2_000;

interface PolledArtifact {
  id: string;
  name: string;
  bytes: number;
  contentType: string;
  downloadPath: string;
  kind?: string;
  expiresAt?: string;
}

/** An unparseable expiry is treated as not expired: hiding a file is worse than a 404 on download. */
function isExpired(expiresAt: string | undefined): boolean {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && at <= Date.now();
}

interface PolledRun {
  status: AiAgentRunStatus;
  summary: string | null;
  computeCents: number;
  costCents: number;
  artifacts: PolledArtifact[];
  /** Progress ring from `GET /ai/agents/runs/:id` (routes/aiAgents.ts `progress`). */
  progress?: ChatRunProgressEntry[];
  /** `RunTraceIntentRowInput` rows linked to the run (`intents`). */
  intents?: PolledIntent[];
  /** Run profile; `device_troubleshooting` runs get the Continue button. */
  profile?: string;
  /** Set for a run launched under a Wisp grant. */
  wisp?: { grantorName: string | null } | null;
  /** Analysis chain fields; any may be absent when the web is ahead of the API. */
  chainDepth?: number;
  chain?: Array<{ id: string; step: number }> | null;
  analysisGoal?: string | null;
  analysis?: { findings: Array<{ severity: string }> } | null;
}

interface PolledIntent {
  id?: string;
  status: string;
  actionName?: string;
  approvalScope?: AiApprovalScope | null;
  decidedVia?: string | null;
  /** The approval card's label copy for this step. */
  actionLabel?: string | null;
  /** The CALLER's own pending approval_requests row; null when they cannot decide it. */
  approvalRequestId?: string | null;
  /** That row's impact text, as the Approvals inbox shows it; null alongside approvalRequestId. */
  riskSummary?: string | null;
}

interface AiRunCardProps {
  runId: string;
  /** Status from the tool result, shown before the first poll returns. */
  initialStatus: 'queued' | 'running' | 'completed' | 'failed';
  /** Live state from the SSE stream, when a turn happened to be open. */
  run: ChatRunState | undefined;
  /**
   * Device-troubleshooting runs: asks the hosting chat to send a follow-up
   * message. Calls no API itself; the button renders only when provided.
   */
  onContinue?: (runId: string) => void;
  /**
   * Overrides the read path (default `/ai/agents/runs/:id`). Ticket-scoped
   * callers pass their own, because the generic one needs ai_agents:read.
   * When set, the "open the full run" link is hidden: that page needs the
   * same permission.
   */
  pollPath?: string;
}

/**
 * Which run statuses mean "this will never change again", as a TOTAL map over
 * `AiAgentRunStatus`. Deliberately a map and not a hand-written `Set<string>`:
 * a status added upstream is a compile error here, instead of silently reading
 * as non-terminal — which would leave every open tab polling that run every
 * five seconds forever and never show the "open the full run" link.
 */
const TERMINAL_BY_STATUS: Record<AiAgentRunStatus, boolean> = {
  queued: false,
  running: false,
  // Still going: it is waiting on a human, not finished.
  awaiting_approval: false,
  completed: true,
  failed: true,
  cancelled: true,
  expired: true,
  skipped: true,
  // AI model registry W03: model unavailable / refused — final, like skipped.
  blocked: true,
};

/**
 * Statuses whose run row never changes again: the terminal ones, plus
 * `awaiting_approval` (nothing moves a run out of it today, #11965). Polling
 * can still continue on one of these while this viewer has a step to decide
 * (see `tick`): the steps change even though the status does not. Kept apart
 * from TERMINAL_BY_STATUS so the status copy and the "open the full run" link
 * still treat an approval-parked run as in flight. Total map for the same
 * reason as above.
 */
const SETTLED_FOR_POLLING: Record<AiAgentRunStatus, boolean> = {
  ...TERMINAL_BY_STATUS,
  awaiting_approval: true,
};

function isSettled(status: string | undefined): boolean {
  return status !== undefined && SETTLED_FOR_POLLING[status as AiAgentRunStatus] === true;
}

function isTerminal(status: string): boolean {
  return TERMINAL_BY_STATUS[status as AiAgentRunStatus] === true;
}

/**
 * The chat surface for an `analysis` run (execution-plane spec §5.5).
 *
 * POLLING IS THE SOURCE OF TRUTH, not the `run` prop. The SSE stream only
 * exists for the duration of a turn, so for a run whose turn already closed
 * (the common case: ask, wait, read) no event ever reaches the browser. `run`
 * is a live upgrade for the case where the technician kept typing while the
 * run worked. (Chat-initiated launch is currently disabled — #6086 — so today
 * every run reaching this card was started by a preconfigured agent; this
 * polling contract is unaffected either way and stays ready for when
 * delegated authorization lands.)
 *
 * Artifacts are anchors with `download`, but the click handler
 * (`downloadArtifact`) fetches through the authenticated API and saves a Blob
 * instead of letting the browser navigate to the route directly — the same
 * pattern as `RunArtifactsSection`. The route serves the bytes as
 * `Content-Disposition: attachment` (spec §8). Nothing here renders artifact
 * CONTENT: a name and a size, and the bytes only ever leave as a file. The
 * name is rendered as a React text child, so an artifact called
 * `<img src=x onerror=…>` is escaped, never parsed.
 */
export default function AiRunCard({ runId, initialStatus, run, onContinue, pollPath }: AiRunCardProps) {
  const { t } = useTranslation('ai');
  const [polled, setPolled] = useState<PolledRun | null>(null);
  // Bumped after a decide so the poll effect restarts and re-reads at once
  // (it also revives a poll that had stopped).
  const [pollNonce, setPollNonce] = useState(0);
  const [decidingIds, setDecidingIds] = useState<ReadonlySet<string>>(new Set());
  // #13279: the critical (L4) re-auth per step, asked for once the server
  // answers that step's approve with `reauth_required`; and the step's last
  // decide failure that has its own copy.
  const reauth = useApprovalReauth();
  // An account with neither a password nor an authenticator is not asked to confirm with one.
  const canConfirm = approvalReauthModes(useAuthStore((state) => state.user)).length > 0;
  const [stepErrors, setStepErrors] = useState<Record<string, string>>({});

  // A live settled result beats a poll that predates it.
  const status = run && isSettled(run.status) && !isSettled(polled?.status)
    ? run.status
    : polled?.status ?? run?.status ?? initialStatus;
  const liveSettled = run !== undefined && isSettled(run.status);
  const polledSettled = isSettled(polled?.status);
  // Read by the poll effect without being a dependency (a dep would restart it
  // when the one-shot poll lands and fetch again).
  const polledRef = useRef<PolledRun | null>(null);
  polledRef.current = polled;
  const runIsTerminal = isTerminal(status);
  /**
   * True only when a `run_result` event actually reached this tab — i.e. a turn
   * was open when the run landed. False for the common case (ask, walk away).
   */
  const deliveredLive = run !== undefined && isTerminal(run.status);

  useEffect(() => {
    // A live TERMINAL result normally ends polling, but `polled` may still hold
    // an in-progress response (partial cost). So unless a terminal poll has
    // already landed, take ONE more poll to land the settled state (cost,
    // files), retried at most SETTLING_POLL_RETRIES times if it fails. A live `awaiting_approval` is different: it carries a
    // count but not the steps, so the poll keeps running to load them and
    // stops itself below once nothing is left for this viewer to decide.
    // "Landed" means a TERMINAL poll: an approval-parked one predates the live
    // result and carries a partial cost.
    const current = polledRef.current;
    if (deliveredLive && isTerminal(current?.status ?? '')) return;
    const oneShot = deliveredLive;
    // Per-effect flags: a shared ref would be reset by the NEXT effect run while
    // this run's in-flight tick was still pending, letting it re-arm a timer.
    let cancelled = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settlingRetriesLeft = SETTLING_POLL_RETRIES;
    let settleGraceLeft = SETTLE_GRACE_POLLS;

    const tick = async () => {
      if (cancelled || settled) return;
      try {
        const res = await fetchWithAuth(pollPath ?? `/ai/agents/runs/${runId}`);
        // A non-OK response falls THROUGH to the reschedule below, deliberately.
        // Returning here would exit before the `setTimeout` and stop polling
        // permanently on a single 500 — or on a 403 after an org-access change —
        // freezing the card on its spinner with no error and no retry, which is
        // strictly worse than the transient-failure behaviour promised below.
        if (res.ok) {
          const body = (await res.json()) as { data?: PolledRun };
          if (cancelled) return;
          if (body.data) {
            setPolled(body.data);
            // The settling poll is done once it reads the run as terminal, like
            // the live result; a read that still says running or
            // awaiting_approval is stale and falls through to the bounded retry.
            if (oneShot) {
              if (isTerminal(body.data.status)) { settled = true; return; }
            } else {
              // Keep polling a settled run only while a pending step is THIS
              // viewer's to decide (it leaves the list once decided). A step
              // only someone else can decide never ends this tab's polling.
              const hasActionable = (body.data.intents ?? []).some(
                (i) => i.status === 'pending_approval' && !!i.approvalRequestId,
              );
              // #11965: an approved or executing step has not finished yet. Once
              // it does, a troubleshooting run settles to `completed`, so keep
              // polling until no step is approved or executing.
              const intents = body.data.intents ?? [];
              const stepRunning = body.data.status === 'awaiting_approval' && intents.some(
                (i) => i.status === 'approved' || i.status === 'executing',
              );
              // Every step final but the run not yet settled: a few more polls.
              const awaitingSettle = body.data.status === 'awaiting_approval' && intents.length > 0
                && !intents.some((i) => i.status === 'pending_approval' || i.status === 'approved' || i.status === 'executing')
                && settleGraceLeft > 0;
              if (awaitingSettle) settleGraceLeft -= 1;
              if (isSettled(body.data.status) && !hasActionable && !stepRunning && !awaitingSettle) {
                // A finished run, or a parked one with no step left to run, never changes on its own; keep polling and every open
                // chat with an old run card becomes a background request forever.
                settled = true;
                return;
              }
            }
          }
        }
      } catch {
        // A transient failure is not worth a visible error on a card whose
        // whole job is "this is still working" — the next tick retries.
      }
      if (cancelled || settled) return;
      if (oneShot) {
        // A failed or stale settling poll gets a short, bounded retry; the
        // settled cost is otherwise shown from a single request.
        if (settlingRetriesLeft <= 0) return;
        settlingRetriesLeft -= 1;
        timer = setTimeout(() => void tick(), SETTLING_POLL_RETRY_MS);
        return;
      }
      timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  // `liveSettled` restarts the poll when a live approval park arrives, so its
  // steps load at once instead of on the next 5 s tick.
  }, [runId, pollPath, liveSettled, deliveredLive, pollNonce]);

  const summary = polled?.summary ?? run?.summary ?? null;
  const polledArtifacts = polled?.artifacts;
  // An analysis run's card lists only its unexpired output files; an expired
  // artifact would 404 on download (the run page shows it as expired).
  // Live stream artifacts carry no kind/expiry, so they are not listed until a
  // poll has landed to filter them.
  const artifacts: PolledArtifact[] = polledArtifacts
    ? polled?.profile === 'analysis'
      ? polledArtifacts.filter((a) => a.kind === 'output' && !isExpired(a.expiresAt))
      : polledArtifacts
    : [];
  // Live and polled steps merge by ordinal (live wins), so a stream attached
  // mid-run and the 5 s poll never double a step.
  const byOrdinal = new Map<number, ChatRunProgressEntry>();
  for (const p of polled?.progress ?? []) byOrdinal.set(p.ordinal, p);
  for (const p of run?.progress ?? []) byOrdinal.set(p.ordinal, p);
  const progress = [...byOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal);

  const polledPending = polled?.intents?.filter((i) => i.status === 'pending_approval').length;
  const pendingCount = polled?.status === 'awaiting_approval' && polledPending !== undefined
    ? polledPending
    : run?.pendingIntentCount ?? polledPending;

  const pendingIntents = (polled?.intents ?? []).filter(
    (i): i is PolledIntent & { id: string } => i.status === 'pending_approval' && typeof i.id === 'string',
  );

  const cardTitle = t('aiRunCard.title');
  // A step that left the pending list (decided anywhere, expired) takes its
  // typed re-auth and error with it.
  const pendingIdsKey = pendingIntents.map((i) => i.id).join(',');
  const { retain: retainReauth } = reauth;
  const cardRef = useRef<HTMLDivElement>(null);
  const { hold, land } = useKeptFocus();
  const decidedStep = useRef('');
  useEffect(() => {
    const live = pendingIdsKey ? pendingIdsKey.split(',') : [];
    if (decidedStep.current && !live.includes(decidedStep.current)) {
      decidedStep.current = '';
      // To the card, not to the next step: a second Enter would decide that one unread.
      land(() => {
        if (cardRef.current) borrow(cardRef.current, { tabindex: '-1', role: 'group', 'aria-label': cardTitle });
        return cardRef.current;
      });
    }
    retainReauth(live);
    setStepErrors((cur) => {
      const stale = Object.keys(cur).filter((id) => !live.includes(id));
      if (stale.length === 0) return cur;
      const next = { ...cur };
      for (const id of stale) delete next[id];
      return next;
    });
    // `retainReauth` is a fresh closure each render; the id list is the input.
  }, [pendingIdsKey]);

  const setStepError = (id: string, message: string | null) =>
    setStepErrors((cur) => {
      if (message === null) {
        if (!(id in cur)) return cur;
        const next = { ...cur };
        delete next[id];
        return next;
      }
      return { ...cur, [id]: message };
    });

  // A step that asks for the password takes the person to its field once it is
  // drawn, unless they went on to another control while the answer was away.
  const fieldWanted = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const button = fieldWanted.current;
    fieldWanted.current = null;
    // Safari gives a pressed button no focus: then it is on what stands around it.
    if (!button || !document.activeElement?.contains(button)) return;
    button.closest('li')?.querySelector('input')?.focus();
  }, [stepErrors]);
  const askReauth = (id: string, button: HTMLElement) => {
    fieldWanted.current = button;
    setStepError(id, reauth.message('reauthRequired'));
  };

  const decide = async (intent: PolledIntent & { id: string }, decision: 'approve' | 'deny', button: HTMLElement) => {
    const requestId = intent.approvalRequestId;
    if (!requestId || decidingIds.has(intent.id)) return;
    if (decision === 'approve' && !reauth.ready(intent.id)) {
      askReauth(intent.id, button);
      return;
    }
    hold(button);
    decidedStep.current = intent.id;
    // Taken (and cleared) for this one approve; a deny never carries it.
    const secret = decision === 'approve' ? reauth.take(intent.id) : undefined;
    let secretSent = false;
    setStepError(intent.id, null);
    setDecidingIds((cur) => new Set(cur).add(intent.id));
    try {
      const scope = intent.approvalScope ?? null;
      const outcome = decision === 'approve'
        ? await decideIntentApproval(requestId, 'approve', undefined, scope,
          reauth.decideOpts(secret, () => { secretSent = true; }))
        : await decideIntentApproval(requestId, 'deny', undefined, scope);
      // Retryable outcomes keep a secret no POST carried; anything else
      // settles the step and drops its re-auth state.
      if (outcome === 'needs_device' || outcome === 'fresh_factor_required') {
        reauth.keepUnsent(intent.id, secret, secretSent);
      } else {
        reauth.forget(intent.id);
      }
      const copy =
        outcome === 'needs_device' ? 'aiApprovalDialog.noApproverDevice'
          : outcome === 'not_sole_approver' ? 'aiApprovalDialog.notSoleApprover'
            : outcome === 'fresh_factor_required' ? 'aiApprovalDialog.freshFactorRequired'
              : null;
      // `refused` was already shown as an error by decideIntentApproval.
      if (copy) showToast({ type: 'error', message: t(/* i18n-dynamic */ copy) });
    } catch (err) {
      // #13279: the critical re-auth's own failures, in the inbox's copy, on
      // the step itself (runAction has already toasted the server's refusal,
      // except `reauth_required`: that is said at the field alone).
      const reauthKind = reauth.failure(intent.id, err, secret, secretSent);
      if (reauthKind) {
        if (reauthKind === 'reauthRequired') askReauth(intent.id, button);
        else setStepError(intent.id, reauth.message(reauthKind));
        return;
      }
      // #13572: the request's target was removed (the 410, or the 409 once
      // the reaper closed the row, naming why). runAction or the approve's
      // challenge has already toasted it; say it on the step too.
      if (err instanceof ActionError && (err.status === 410 || err.status === 409) && isTargetRemovedRefusal(err.body)) {
        reauth.forget(intent.id);
        setStepError(intent.id, t('approvals:errors.targetRemoved'));
        return;
      }
      if (err instanceof ActionError && err.status === 410) {
        reauth.forget(intent.id);
        setStepError(intent.id, t('approvals:errors.expired'));
        return;
      }
      // This route's 401 is a refused proof, not a session expiry (no redirect;
      // runAction has toasted it). If it spent a typed secret, say so on the
      // step too, where the emptied field is.
      if (err instanceof ActionError && err.status === 401) {
        if (secretSent) setStepError(intent.id, t('aiApprovalDialog.decideFailed'));
        return;
      }
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: isNoApproverDeviceError(err)
            ? t('aiApprovalDialog.noApproverDevice')
            : err instanceof CeremonyError
              ? t('aiApprovalDialog.verificationFailed')
              : t('aiApprovalDialog.decideFailed'),
        });
      }
    } finally {
      setDecidingIds((cur) => {
        const next = new Set(cur);
        next.delete(intent.id);
        return next;
      });
      setPollNonce((n) => n + 1);
    }
  };

  const inChain = (polled?.chain?.length ?? 0) > 1;
  const chainStep = (polled?.chainDepth ?? 0) + 1;
  // Analysis runs only, and only from a SETTLED poll response: the stream can
  // report `completed` before a poll lands (a "$0.00" would misstate the spend)
  // or while `polled` still holds a mid-run response with a partial cost.
  const costLabel = runIsTerminal && polledSettled && polled?.profile === 'analysis' && typeof polled.costCents === 'number'
    ? formatCurrency((polled.costCents + (polled.computeCents ?? 0)) / 100)
    : null;
  const analysisGoal = polled?.analysisGoal ?? null;
  const findings = polled?.analysis?.findings ?? null;
  const highFindings = findings ? findings.filter((f) => f.severity === 'high').length : 0;

  const showContinue = onContinue !== undefined
    && polled?.profile === 'device_troubleshooting'
    && isSettled(status);

  const StatusIcon = status === 'completed'
    ? CheckCircle
    : status === 'failed'
      ? XCircle
      : status === 'queued' || isSettled(status)
        ? Clock
        : Loader2;
  // Spin only while the run is genuinely in flight; every settled status is static.
  const spinning = StatusIcon === Loader2;

  return (
    <div
      ref={cardRef}
      data-testid="ai-run-card"
      className="my-1 rounded-md border border-gray-200 bg-gray-50/50 p-3 dark:border-gray-700 dark:bg-gray-800/50"
    >
      <div className="flex items-center gap-2 text-xs font-medium">
        <StatusIcon
          className={`h-3.5 w-3.5 ${status === 'failed' ? 'text-red-600' : status === 'completed' ? 'text-green-600' : spinning ? 'animate-spin text-gray-500' : 'text-gray-500'}`}
        />
        <span>{cardTitle}</span>
        <MaturityBadge feature="ai_analysis_runs" />
        {inChain && (
          <span data-testid="ai-run-card-step" className="text-muted-foreground">
            · {t('aiRunCard.chainStep', { step: chainStep })}
          </span>
        )}
        <span data-testid="ai-run-card-status" className="text-muted-foreground">
          {t(/* i18n-dynamic */ `aiRunCard.status.${status}`, status)}
        </span>
        {costLabel !== null && (
          <span data-testid="ai-run-card-cost" className="text-muted-foreground">
            · {costLabel}
          </span>
        )}
      </div>

      {analysisGoal && (
        <p data-testid="ai-run-card-goal" className="mt-2 text-xs">
          {t('aiRunCard.goal', { goal: analysisGoal })}
        </p>
      )}

      {findings && (
        <p data-testid="ai-run-card-findings" className="mt-1 text-xs">
          {t('aiRunCard.findings', { count: findings.length })}
          {highFindings > 0 && <> {t('aiRunCard.findingsHigh', { count: highFindings })}</>}
        </p>
      )}

      {progress.length > 0 && (
        <ol data-testid="ai-run-card-progress" className="mt-2 space-y-0.5 text-xs text-muted-foreground">
          {progress.map((p) => (
            <li key={p.ordinal}>{p.label}</li>
          ))}
        </ol>
      )}

      {status === 'awaiting_approval' && pendingCount !== 0 && (
        <div data-testid="ai-run-card-approvals" className="mt-2 text-xs">
          <p>
            {pendingCount !== undefined
              ? t('aiRunCard.approvals.pending', { count: pendingCount })
              : t('aiRunCard.approvals.waiting')}
          </p>
          <a href="/approvals" className="underline">{t('aiRunCard.approvals.review')}</a>
        </div>
      )}

      {pendingIntents.length > 0 && (
        <ul aria-label={t('aiRunCard.stepApprovals.title')} className="mt-2 space-y-1.5 text-xs">
          {pendingIntents.map((intent) => (
            <li
              key={intent.id}
              data-testid="ai-run-card-step-approval"
              className="rounded border border-amber-200 bg-amber-50/50 p-2 dark:border-amber-900 dark:bg-amber-950/20"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">{intent.actionLabel ?? intent.actionName}</span>
                {polled?.wisp?.grantorName && (
                  <span className="rounded bg-gray-200 px-1.5 py-0.5 text-[10px] dark:bg-gray-700">
                    {t('aiRunCard.stepApprovals.wispFor', { name: polled.wisp.grantorName })}
                  </span>
                )}
              </div>
              {intent.riskSummary && (
                <p
                  data-testid={`ai-run-card-step-impact-${intent.id}`}
                  className="mt-1 whitespace-pre-wrap break-words text-foreground/80"
                >
                  {intent.riskSummary}
                </p>
              )}
              {intent.approvalRequestId && reauth.required(intent.id) && (
                // Without a way to confirm this is the one sentence that the press brings, so it is read out.
                <div role={canConfirm ? undefined : 'alert'}>
                  <ApprovalReauthEntry
                    {...reauth.entryProps(intent.id, decidingIds.has(intent.id), () => setStepError(intent.id, null))}
                  />
                </div>
              )}
              {intent.approvalRequestId ? (
                // Not `disabled`, which would drop the focus: `decide` returns early, or says what is missing.
                <div
                  className="mt-1.5 flex gap-1.5"
                  onKeyDown={(event) => {
                    // A held Enter decides once, also when the answer comes under it.
                    if (event.key === 'Enter' && event.repeat) event.preventDefault();
                  }}
                >
                  <button
                    type="button"
                    data-testid={`ai-run-card-step-approve-${intent.id}`}
                    aria-disabled={decidingIds.has(intent.id) || !reauth.ready(intent.id) || undefined}
                    onClick={({ currentTarget }) => void decide(intent, 'approve', currentTarget)}
                    className="rounded bg-primary px-2 py-1 text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  >
                    {t('aiRunCard.stepApprovals.approve')}
                  </button>
                  <button
                    type="button"
                    data-testid={`ai-run-card-step-deny-${intent.id}`}
                    aria-disabled={decidingIds.has(intent.id) || undefined}
                    onClick={({ currentTarget }) => void decide(intent, 'deny', currentTarget)}
                    className="rounded border border-gray-300 px-2 py-1 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 dark:border-gray-600"
                  >
                    {t('aiRunCard.stepApprovals.deny')}
                  </button>
                </div>
              ) : (
                <p className="mt-1 text-muted-foreground">{t('aiRunCard.stepApprovals.waitingForApprover')}</p>
              )}
              {stepErrors[intent.id] && (canConfirm || stepErrors[intent.id] !== reauth.message('reauthRequired')) && (
                <p role="alert" data-testid={`ai-run-card-step-error-${intent.id}`} className="mt-1 text-red-600 dark:text-red-400">
                  {stepErrors[intent.id]}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}

      {summary && (
        <p data-testid="ai-run-card-summary" className="mt-2 whitespace-pre-wrap text-xs">
          {summary}
        </p>
      )}

      {artifacts.length > 0 && (
        <div data-testid="ai-run-card-files" className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">{t('aiRunCard.files')}</span>
          {artifacts.map((a) => (
            <a
              key={a.id}
              data-testid={`ai-run-card-artifact-${a.id}`}
              href={a.downloadPath}
              download={a.name}
              onClick={downloadArtifact}
              className="inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-900 dark:hover:bg-gray-800"
            >
              <Download className="h-3 w-3" />
              <span>{a.name}</span>
              <span className="text-muted-foreground">{formatBytes(a.bytes)}</span>
            </a>
          ))}
        </div>
      )}

      {/*
        The run finished while nothing was streaming — no turn was open, so no
        `run_result` ever reached this tab and the summary above came from the
        poll, not from the conversation. Say so once, plainly: a technician who
        walked away needs to know the result exists and where it lives, rather
        than assuming the conversation simply never answered. `deliveredLive`
        is the SSE state, so this note never appears for a run the technician
        watched land. A card with a `pollPath` (the ticket panel) has no
        conversation and no run-page link, so it carries no such note (#13384).
      */}
      {!pollPath && runIsTerminal && !deliveredLive && (
        <p data-testid="ai-run-card-offline-notice" className="mt-2 text-xs text-muted-foreground">
          {t('aiRunCard.resultOnRunPage')}
        </p>
      )}

      {showContinue && (
        <button
          type="button"
          data-testid="ai-run-card-continue"
          onClick={() => onContinue?.(runId)}
          className="mt-2 mr-3 rounded border border-gray-300 px-2 py-1 text-xs hover:bg-gray-50 dark:border-gray-600 dark:hover:bg-gray-800"
        >
          {t('aiRunCard.continue')}
        </button>
      )}

      {!pollPath && (runIsTerminal || status === 'awaiting_approval') && (
        <a
          data-testid="ai-run-card-open"
          href={`/ai-agents/runs/${runId}`}
          className="mt-2 inline-block text-xs underline"
        >
          {t('aiRunCard.openRun')}
        </a>
      )}
    </div>
  );
}
