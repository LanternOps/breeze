import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { AiAgentRunTicketProposalDto, TicketReplyHoldCode } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError } from '../../lib/runAction';
import type { MessageText, RunAction } from './ticketActionContext';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { getApprovalAssertion } from '../../stores/authenticator';
import { isNoApproverDeviceError } from '../../lib/intentApprovals';
import { showToast } from '../shared/Toast';
import { i18n } from '../../lib/i18n';
import { watchOutcome } from '../../lib/watchOutcome';
import { useDraftSendCheck } from './useDraftSendCheck';
import type { TicketDetail } from './ticketConfig';
import { draftDisplayText, type TFunction, type TicketAiDraft, type TicketTriageSuggestion } from './ticketWorkbenchTypes';

/** What a "Send as AI assistant" attempt left on the card (kept per draft id). */
export type AiSendOutcome =
  | { kind: 'confirming' }
  | { kind: 'pending' }
  | { kind: 'hold'; code: TicketReplyHoldCode }
  | { kind: 'needs_device' }
  | { kind: 'failed' };

/** The three reads behind the cards. */
type AiRead = 'triage' | 'drafts' | 'proposal';

/** A refusal is no failure: that help is then not for this person. */
const countsAsFailed = (res: Response) => !res.ok && ![401, 403, 404].includes(res.status);

interface Args {
  ticket: TicketDetail | null;
  ticketId: string;
  afterMutation: (optimistic?: Partial<TicketDetail>) => void;
  /** The resolution_note draft prefilled into the open resolve form (owned by the workbench). */
  setResolveDraftId: Dispatch<SetStateAction<string | null>>;
  /** The open ticket's: its messages name it once it is no longer on screen. */
  runAction: RunAction;
  messageText: MessageText;
  t: TFunction;
}

/**
 * The ticket's AI assistance: the ML triage suggestion, the active AI drafts
 * (#4191) and the newest triage run's proposal card (#4211). Moved out of
 * TicketWorkbench unchanged; every write goes through runAction.
 */
export function useTicketAiAssist({ ticket, ticketId, afterMutation, setResolveDraftId, runAction, messageText, t }: Args) {
  const [triageSuggestion, setTriageSuggestion] = useState<TicketTriageSuggestion | null>(null);
  const [triageLoading, setTriageLoading] = useState(false);
  const [failedReads, setFailedReads] = useState<ReadonlySet<AiRead>>(new Set());
  const markRead = useCallback((read: AiRead, failed: boolean) => setFailedReads((prev) => {
    if (prev.has(read) === failed) return prev;
    const next = new Set(prev);
    if (failed) next.add(read); else next.delete(read);
    return next;
  }), []);
  // What is under way, by ticket: an answer changes only the state of its own.
  const [underWay, setUnderWay] = useState<ReadonlySet<string>>(new Set());
  const mark = useCallback((action: 'apply' | 'reject' | 'post', on: boolean) => setUnderWay((prev) => {
    const next = new Set(prev);
    if (on) next.add(`${action} ${ticketId}`); else next.delete(`${action} ${ticketId}`);
    return next;
  }), [ticketId]);
  const applyingTriage = underWay.has(`apply ${ticketId}`);
  const rejectingTriage = underWay.has(`reject ${ticketId}`);
  const postingProposal = underWay.has(`post ${ticketId}`);

  // P2-4 (#4191), Task 11 — active AI drafts (at most one `reply` + one
  // `resolution_note`, per ticket_drafts_active_uq). `draftContent` holds the
  // per-draft editable textarea value, seeded from the fetched content and
  // diverging only when the technician edits before sending.
  const [aiDrafts, setAiDrafts] = useState<TicketAiDraft[]>([]);
  const [draftContent, setDraftContent] = useState<Record<string, string>>({});
  const [sendingDraftId, setSendingDraftId] = useState<string | null>(null);
  const [discardingDraftId, setDiscardingDraftId] = useState<string | null>(null);
  const [sendingAsAiId, setSendingAsAiId] = useState<string | null>(null);
  const [aiSendOutcome, setAiSendOutcome] = useState<Record<string, AiSendOutcome>>({});
  // Read by openResolveForm via a ref (not a direct closure/dependency) so
  // that helper's identity stays stable across ai-drafts refetches — see the
  // comment above openResolveForm for why that stability matters.
  const aiDraftsRef = useRef<TicketAiDraft[]>([]);
  // Synced in a LAYOUT effect, not a passive one. openResolveForm reads this
  // ref from a discrete event handler, and a passive effect is flushed in a
  // later macrotask than the commit that painted the draft — so a status
  // change fired in between (RTL's post-waitFor drain vs React's scheduler
  // under CI load, or a fast user) saw the pre-fetch [] and opened the resolve
  // form with an empty note. A layout effect runs inside the same commit, so
  // there is no window in which the DOM shows the draft but the ref lacks it.
  useLayoutEffect(() => { aiDraftsRef.current = aiDrafts; }, [aiDrafts]);

  const triageRead = useRef(0);
  const refetchTriage = useCallback(async (forTicketId: string) => {
    const mine = ++triageRead.current;
    setTriageLoading(true);
    let suggestion: TicketTriageSuggestion | null = null;
    let failed = false;
    try {
      const res = await fetchWithAuth(`/tickets/${forTicketId}/triage-suggestion`);
      const body = res.ok ? await res.json() : null;
      suggestion = body?.enabled ? (body.suggestion ?? null) : null;
      failed = countsAsFailed(res);
    } catch {
      failed = true;
    }
    if (mine !== triageRead.current) return;
    setTriageSuggestion(suggestion);
    markRead('triage', failed);
    setTriageLoading(false);
  }, [markRead]);

  useEffect(() => {
    if (!ticket || ticket.mergedIntoTicketId) {
      setTriageSuggestion(null);
      return;
    }
    void refetchTriage(ticketId);
    return () => { triageRead.current += 1; };
  }, [ticket, ticketId, refetchTriage]);

  // Loads the (fresh) active-draft list for `forTicketId` from the server —
  // the shared loader behind both the mount/ticket-change effect below AND
  // the post-conflict recovery calls in sendAiDraft/discardAiDraft/
  // submitResolve. Guarded against a ticket switch racing an in-flight fetch
  // via `ticketIdRef` rather than an effect-local `cancelled` flag, since
  // this is also called imperatively outside any effect.
  const ticketIdRef = useRef(ticketId);
  useEffect(() => { ticketIdRef.current = ticketId; }, [ticketId]);

  // Only the newest read says whether it failed: a late one may be followed by a good one.
  const draftsRead = useRef(0);
  const refetchAiDrafts = useCallback(async (forTicketId: string) => {
    const mine = ++draftsRead.current;
    try {
      const res = await fetchWithAuth(`/tickets/${forTicketId}/ai-drafts`);
      const body = res.ok ? await res.json() : null;
      if (ticketIdRef.current !== forTicketId) return; // ticket switched mid-flight
      if (mine === draftsRead.current) markRead('drafts', countsAsFailed(res));
      if (!res.ok) return;
      const drafts: TicketAiDraft[] = Array.isArray(body?.data) ? body.data : [];
      setAiDrafts(drafts);
      setDraftContent((prev) => {
        const next = { ...prev };
        for (const draft of drafts) {
          if (!(draft.id in next)) next[draft.id] = draftDisplayText(draft);
        }
        return next;
      });
    } catch {
      // Best-effort — leave the existing (possibly stale) list rather than
      // clearing it out from under an in-progress edit on a network blip.
      if (ticketIdRef.current === forTicketId && mine === draftsRead.current) markRead('drafts', true);
    }
  }, [markRead]);

  // P2-4 (#4191), Task 11 — active AI drafts, fetched alongside the triage
  // suggestion above. A draft the API stops returning (sent/discarded/
  // consumed elsewhere) simply drops out of `aiDrafts` on the next fetch,
  // which is the only thing the card list renders from.
  useEffect(() => {
    if (!ticket || ticket.mergedIntoTicketId) {
      setAiDrafts([]);
      setDraftContent({});
      return;
    }
    void refetchAiDrafts(ticketId);
  }, [ticket, ticketId, refetchAiDrafts]);

  // #4211 (W01) — the newest triage run's ticketProposal, fetched alongside
  // the AI drafts above. Cleared to null after a successful post (the note
  // is now on the feed; there's nothing left to "post as me").
  const [aiProposal, setAiProposal] = useState<{ runId: string; proposal: AiAgentRunTicketProposalDto } | null>(null);

  const proposalRead = useRef(0);
  const refetchAiProposal = useCallback(async (forTicketId: string) => {
    const mine = ++proposalRead.current;
    // #4211 review: same "best-effort, never clear on failure" contract as
    // refetchAiDrafts above — the guard against a stale response applies to
    // EVERY exit path (not just the success one), and a failed fetch/parse
    // leaves the existing (possibly stale) card rather than nulling it out.
    try {
      const res = await fetchWithAuth(`/tickets/${forTicketId}/ai-proposal`);
      if (ticketIdRef.current !== forTicketId) return; // ticket switched mid-flight
      if (!res.ok) {
        if (mine === proposalRead.current) markRead('proposal', countsAsFailed(res));
        return;
      }
      const body = await res.json();
      if (ticketIdRef.current !== forTicketId) return; // switched while awaiting .json()
      if (mine === proposalRead.current) markRead('proposal', false);
      setAiProposal(body?.data ?? null);
    } catch {
      // Best-effort — leave the existing (possibly stale) card rather than
      // clearing it out from under an in-progress "post as note" action on
      // a network blip.
      if (ticketIdRef.current === forTicketId && mine === proposalRead.current) markRead('proposal', true);
    }
  }, [markRead]);

  // A card that is still shown from an earlier read is not missing.
  const noTriage = failedReads.has('triage');
  const noDrafts = failedReads.has('drafts') && aiDrafts.length === 0;
  const noProposal = failedReads.has('proposal') && aiProposal === null;
  /** Given while one of the three is missing because it could not be read: reads those again. */
  const readFailedAgain = useMemo(() => (noTriage || noDrafts || noProposal ? () => Promise.all([
    noTriage && refetchTriage(ticketId),
    noDrafts && refetchAiDrafts(ticketId),
    noProposal && refetchAiProposal(ticketId),
  ]) : undefined), [noTriage, noDrafts, noProposal, refetchTriage, refetchAiDrafts, refetchAiProposal, ticketId]);

  useEffect(() => {
    if (!ticket || ticket.mergedIntoTicketId) {
      setAiProposal(null);
      return;
    }
    void refetchAiProposal(ticketId);
  }, [ticket, ticketId, refetchAiProposal]);

  // I2 (#4191 final review): without this, ticket A's AI-draft cards (and
  // any in-progress per-draft edits) stayed visible until the new ticket's
  // `refetchAiDrafts` call resolved — a stale card could even be
  // sent/discarded against the wrong ticket. Clear both eagerly on a switch
  // rather than waiting on the `[ticket, ticketId]` refetch effect. #4211
  // (W01) — the proposal card is the same stale-card class.
  useEffect(() => {
    setAiDrafts([]);
    setDraftContent({});
    setAiSendOutcome({});
    setAiProposal(null);
    setFailedReads(new Set());
  }, [ticketId]);

  // #4211 (W01) — "Post as private note": posts aiProposal's summary as an
  // internal note under the calling technician's own identity, then clears
  // the card (the note is now on the feed; nothing left to post).
  const postAiProposalNote = useCallback(async (content: string) => {
    if (!aiProposal || postingProposal) return;
    mark('post', true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${ticketId}/ai-proposal/post-note`, {
          method: 'POST',
          body: JSON.stringify({ runId: aiProposal.runId, content })
        }),
        errorFallback: t('tickets:ticketWorkbench.aiProposal.postFailed'),
        successMessage: t('tickets:ticketWorkbench.aiProposal.posted'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      if (ticketIdRef.current === ticketId) setAiProposal(null);
      // The post created a new private note — refresh the feed.
      afterMutation();
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      mark('post', false);
    }
  }, [afterMutation, aiProposal, postingProposal, mark, runAction, ticketId, t]);

  const applyTriageSuggestion = useCallback(async () => {
    if (!triageSuggestion || applyingTriage) return;
    const body: Partial<Pick<TicketDetail, 'categoryId' | 'priority'>> = {};
    if (triageSuggestion.categoryId !== null) body.categoryId = triageSuggestion.categoryId;
    if (triageSuggestion.priority !== null) body.priority = triageSuggestion.priority;
    if (Object.keys(body).length === 0) return;

    mark('apply', true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${ticketId}/triage-suggestion/apply`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
        errorFallback: t('tickets:ticketWorkbench.triage.applyFailed'),
        successMessage: t('tickets:ticketWorkbench.triage.applied'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      if (ticketIdRef.current === ticketId) setTriageSuggestion(null);
      afterMutation(body);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      mark('apply', false);
    }
  }, [afterMutation, applyingTriage, mark, runAction, ticketId, triageSuggestion, t]);

  const rejectTriageSuggestion = useCallback(async () => {
    if (!triageSuggestion || rejectingTriage) return;
    mark('reject', true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${ticketId}/triage-suggestion/reject`, {
          method: 'POST',
          body: JSON.stringify({}),
        }),
        errorFallback: t('tickets:ticketWorkbench.triage.feedbackFailed'),
        successMessage: t('tickets:ticketWorkbench.triage.feedbackSaved'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      if (ticketIdRef.current === ticketId) setTriageSuggestion(null);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      mark('reject', false);
    }
  }, [mark, rejectingTriage, runAction, ticketId, triageSuggestion, t]);

  // "Send as me" — posts the (possibly technician-edited) draft content as a
  // PUBLIC comment under the calling technician's own identity. Reply drafts
  // only; the API 409s a resolution_note draft here (it's consumed only via
  // the resolve flow's aiDraftId).
  const { states: draftSendChecks, begin: beginDraftSend, look: lookForDraft, retry: checkDraftSendAgain, isLooking } = useDraftSendCheck(ticketId);
  const sendAiDraft = useCallback(async (draft: TicketAiDraft) => {
    // Scoped to this draft's own id — each draft card is an independent
    // operation (#4469). Guarding on "any in-flight action" blocked acting on
    // one card while the other was mid-request, even though the button
    // itself wasn't visually disabled.
    if (sendingDraftId === draft.id || discardingDraftId === draft.id || isLooking(draft.id)) return;
    const content = (draftContent[draft.id] ?? draftDisplayText(draft)).trim();
    if (!content) return;
    setSendingDraftId(draft.id);
    const named = messageText();
    const lost = beginDraftSend(content);
    const outcome = watchOutcome(named);
    try {
      await runAction({
        request: outcome.sent(() => fetchWithAuth(`/tickets/${ticketId}/ai-drafts/${draft.id}/send`, {
          method: 'POST',
          body: JSON.stringify({ content }),
        })),
        suppressErrorToast: outcome.suppressErrorToast,
        errorFallback: t('tickets:ticketWorkbench.aiDraft.sendFailed'),
        successMessage: t('tickets:ticketWorkbench.aiDraft.sent'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      setAiDrafts((prev) => prev.filter((d) => d.id !== draft.id));
      // The send created a new public comment — refresh the feed.
      afterMutation();
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      if (outcome.isNotKnown()) {
        const result = await lookForDraft(draft.id, lost);
        if (result === 'sent') {
          showToast({ type: 'success', message: named(i18n.t('tickets:ticketComposer.replyWasSent')) });
          setAiDrafts((prev) => prev.filter((d) => d.id !== draft.id));
          afterMutation();
          return;
        }
        if (result === 'missing') {
          showToast({ type: 'error', message: named(i18n.t('tickets:ticketComposer.failedSend', { error: i18n.t('tickets:ticketComposer.notInConversation') })) });
        } else outcome.saidNotKnown(i18n.t('tickets:ticketComposer.sendNotKnown'));
      }
      // A non-401 failure (typically a 409 — someone else already sent or
      // discarded this exact draft) would otherwise leave the card mounted
      // and interactive on stale local state, looping the same 409 on every
      // retry. Refetch the real active-draft list so a now-gone draft's
      // card actually disappears.
      if (err.status !== 401) void refetchAiDrafts(ticketId);
    } finally {
      setSendingDraftId((id) => (id === draft.id ? null : id));
    }
  }, [afterMutation, beginDraftSend, discardingDraftId, draftContent, isLooking, lookForDraft, messageText, refetchAiDrafts, runAction, sendingDraftId, ticketId, t]);

  // "Send as AI assistant" (W07, reviewed AI replies). The first POST carries
  // no proof and runs OUTSIDE runAction so a 403 `step_up_required` can be
  // answered with the approval ceremony instead of an error toast (the
  // decideIntentApproval pattern). Every other first response is handed to
  // runAction untouched, so toasts and error mapping live in one place. A hold
  // is an outcome (200 `{ hold }`), not an error: it is returned, never toasted.
  // `text` is the text the card displays, sent on every attempt: the server
  // decides only an offer that pins exactly that text, and re-offers otherwise.
  const sendAiDraftAsAi = useCallback(async (draft: TicketAiDraft, text: string): Promise<AiSendOutcome | null> => {
    if (sendingAsAiId === draft.id || sendingDraftId === draft.id || discardingDraftId === draft.id || isLooking(draft.id)) return null;
    const named = messageText();
    const url = `/tickets/${ticketId}/ai-drafts/${draft.id}/send-as-ai`;
    // The assistant's reply comes into the conversation later, by another author: no look there says
    // whether this press was taken. The list of drafts does, and it is read again.
    const outcome = watchOutcome(named);
    const notKnown = i18n.t('tickets:ticketComposer.sendNotKnown');
    const body: { body: string } = { body: text };
    const setOutcome = (outcome: AiSendOutcome | null) =>
      setAiSendOutcome((prev) => {
        const next = { ...prev };
        if (outcome) next[draft.id] = outcome; else delete next[draft.id];
        return next;
      });

    setSendingAsAiId(draft.id);
    setOutcome(null);
    try {
      let first: Response;
      try {
        // runaction-exempt: the proofless first attempt. runAction toasts every
        // failure it sees, and a 403 `step_up_required` here is answered with
        // the approval ceremony and ONE retry, so toasting it would report a
        // failure a beat before the send succeeds. Nothing is swallowed: any
        // other response is handed to the runAction call below untouched, and
        // the catch reproduces runAction's own transport-error toast.
        first = await outcome.sent(() => fetchWithAuth(url, { method: 'POST', body: JSON.stringify(body), skipUnauthorizedRetry: true }))();
      } catch {
        if (outcome.suppressErrorToast(0, undefined)) {
          outcome.saidNotKnown(notKnown);
          void refetchAiDrafts(ticketId);
        } else showToast({ message: named(t('tickets:ticketWorkbench.aiDraft.sendFailed')), type: 'error' });
        setOutcome({ kind: 'failed' });
        return { kind: 'failed' };
      }

      // Set only after a successful ceremony: the second POST, carrying the proof.
      let withProof: { body: string; proof: unknown } | null = null;
      if (first.status === 403) {
        const stepUp = await first.clone().json().catch(() => null) as { error?: unknown; approvalRequestId?: unknown } | null;
        if (stepUp?.error === 'step_up_required' && typeof stepUp.approvalRequestId === 'string') {
          setOutcome({ kind: 'confirming' });
          let proof: unknown;
          try {
            proof = await getApprovalAssertion('/mobile/approvals', stepUp.approvalRequestId);
          } catch (err) {
            if (isNoApproverDeviceError(err)) {
              setOutcome({ kind: 'needs_device' });
              return { kind: 'needs_device' };
            }
            // Cancelled or failed ceremony: nothing was sent. Say so, so a
            // failed verification never looks like a click that did nothing.
            showToast({ message: named(t('tickets:ticketWorkbench.aiDraft.sendFailed')), type: 'error' });
            setOutcome(null);
            return null;
          }
          withProof = { ...body, proof };
        }
      }
      const proofBody = withProof;

      const data = await runAction<{ data?: { sent?: boolean; pending?: boolean; hold?: TicketReplyHoldCode } } | null>({
        request: outcome.sent(() => proofBody
          ? fetchWithAuth(url, { method: 'POST', body: JSON.stringify(proofBody) })
          : Promise.resolve(first)),
        suppressErrorToast: outcome.suppressErrorToast,
        errorFallback: t('tickets:ticketWorkbench.aiDraft.sendFailed'),
        // A 401 here can be a rejected assertion rather than an expired session.
        treatUnauthorizedAsError: (b) => (b as { error?: unknown } | null)?.error === 'assertion_failed',
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
      });
      const result = data?.data;
      if (result?.hold) {
        const held: AiSendOutcome = { kind: 'hold', code: result.hold };
        setOutcome(held);
        void refetchAiDrafts(ticketId);
        return held;
      }
      setOutcome({ kind: 'pending' });
      showToast({ message: named(t('tickets:ticketWorkbench.aiDraft.pendingSent')), type: 'success' });
      void refetchAiDrafts(ticketId);
      afterMutation();
      return { kind: 'pending' };
    } catch (err) {
      if (!(err instanceof ActionError)) {
        // Not already toasted by runAction: report it, never an unhandled rejection.
        showToast({ message: named(t('tickets:ticketWorkbench.aiDraft.sendFailed')), type: 'error' });
        setOutcome({ kind: 'failed' });
        return { kind: 'failed' };
      }
      setOutcome(null);
      outcome.saidNotKnown(notKnown);
      // A 409 (no longer active) or similar leaves a stale card: reload the list.
      if (err.status !== 401) void refetchAiDrafts(ticketId);
      return null;
    } finally {
      setSendingAsAiId((id) => (id === draft.id ? null : id));
    }
  }, [afterMutation, discardingDraftId, isLooking, messageText, refetchAiDrafts, runAction, sendingAsAiId, sendingDraftId, ticketId, t]);

  // Discards a draft (either kind) without acting on it.
  const discardAiDraft = useCallback(async (draft: TicketAiDraft) => {
    // Scoped to this draft's own id — see sendAiDraft above (#4469).
    if (sendingDraftId === draft.id || discardingDraftId === draft.id || isLooking(draft.id)) return;
    setDiscardingDraftId(draft.id);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${ticketId}/ai-drafts/${draft.id}/discard`, { method: 'POST' }),
        errorFallback: t('tickets:ticketWorkbench.aiDraft.discardFailed'),
        successMessage: t('tickets:ticketWorkbench.aiDraft.discarded'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      setAiDrafts((prev) => prev.filter((d) => d.id !== draft.id));
      setResolveDraftId((id) => (id === draft.id ? null : id));
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      // Same stale-card recovery as sendAiDraft — a non-401 failure here is
      // typically a 409 (already sent/discarded/consumed elsewhere).
      if (err.status !== 401) {
        void refetchAiDrafts(ticketId);
        setResolveDraftId((id) => (id === draft.id ? null : id));
      }
    } finally {
      setDiscardingDraftId((id) => (id === draft.id ? null : id));
    }
  }, [discardingDraftId, refetchAiDrafts, runAction, sendingDraftId, setResolveDraftId, ticketId, t]);

  return {
    triageSuggestion,
    triageLoading,
    readFailedAgain,
    applyingTriage,
    rejectingTriage,
    applyTriageSuggestion,
    rejectTriageSuggestion,
    aiDrafts,
    setAiDrafts,
    aiDraftsRef,
    draftContent,
    setDraftContent,
    sendingDraftId,
    discardingDraftId,
    sendAiDraft,
    draftSendChecks,
    checkDraftSendAgain,
    sendAiDraftAsAi,
    sendingAsAiId,
    aiSendOutcome,
    discardAiDraft,
    refetchAiDrafts,
    aiProposal,
    postingProposal,
    postAiProposalNote,
  };
}

export type TicketAiAssist = ReturnType<typeof useTicketAiAssist>;
