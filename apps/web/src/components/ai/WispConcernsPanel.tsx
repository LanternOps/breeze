import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { CONCERN_FEEDBACK_NOTE_MAX, CONCERN_KIND_TO_ENTITY_KIND, CONCERN_SEVERITIES, foldedUnderRollup } from '@breeze/shared';
import type { Concern, ConcernProposal, ConcernSeverity, ConcernStatus, ConcernSubjectKind, PermissionResource, WispNeedsYouCount } from '@breeze/shared';
import {
  dismissWispConcern,
  feedbackWispConcern,
  loadWispConcerns,
  resolveWispConcern,
  snoozeWispConcern,
} from '../../lib/wispConcernsApi';
import { ActionError } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { EntityLink, type EntityKind } from '@/components/shared/EntityLink';
import { showToast } from '@/components/shared/Toast';
import { useAiStore } from '@/stores/aiStore';
import { useOrgStore } from '@/stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatRelativeTime } from '@/lib/utils';
import { parseConcernProposal } from '@/lib/wispConcernProposal';
import { wispAttemptSentence } from '@/lib/wispAttemptSentence';
import { NEEDS_YOU_HASH, concernIdFromHash } from '../wisp/wispThreadHash';
import { needsYouOrder } from '../wisp/wispHome';
import { safeActivityHref } from '../wisp/wispActivity';
import { claimSamePageHashClick } from '../../lib/samePageHashClick';
import WispTalkButton from '../wisp/WispTalkButton';
import WispConcernAcknowledge from './WispConcernAcknowledge';
import {
  dropConcernDraft,
  dropConcernDrafts,
  dropSettledConcernDrafts,
  toggleConcernDraft,
  typeConcernDraft,
  useWispConcernDrafts,
} from './wispConcernDrafts';

const LIVE: ConcernStatus[] = ['open', 'snoozed'];
const ALL: ConcernStatus[] = ['open', 'snoozed', 'resolved', 'dismissed'];
const OUTCOME_MAX = 1000;

// High first.
const SEVERITY_ORDER: ConcernSeverity[] = [...CONCERN_SEVERITIES].reverse();

const SEVERITY_DOT: Record<ConcernSeverity, string> = {
  high: 'bg-destructive',
  medium: 'bg-amber-500',
  low: 'bg-sky-500',
  info: 'bg-muted-foreground',
};

/**
 * Subjects linked to their record, and the permission its read asks for. An
 * organization is linked by its name; an incident is the concern itself.
 */
const SUBJECT_RECORD: Partial<Record<ConcernSubjectKind, { kind: EntityKind; resource: PermissionResource }>> = {
  ticket: { kind: 'ticket', resource: 'tickets' },
  device: { kind: 'device', resource: 'devices' },
  alert: { kind: 'alert', resource: 'alerts' },
  site: { kind: 'site', resource: 'sites' },
  quote: { kind: 'quote', resource: 'quotes' },
  invoice: { kind: 'invoice', resource: 'invoices' },
  contract: { kind: 'contract', resource: 'contracts' },
};

/** The outcome the server writes when it closes a concern whose record is gone (or moved to another organization). */
const SUBJECT_GONE = 'subject_gone';

/** The concern as the chat draft quotes it: one line, cut at a word. */
const DISCUSS_LABEL_MAX = 240;
function discussLabel(summary: string): string {
  const line = summary.replace(/\s+/g, ' ').trim();
  const chars = [...line];
  if (chars.length <= DISCUSS_LABEL_MAX) return line;
  const cut = chars.slice(0, DISCUSS_LABEL_MAX).join('');
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > cut.length / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function readHashId(): string | null {
  return concernIdFromHash(typeof window === 'undefined' ? '' : window.location.hash);
}

/**
 * "See everything" leaves a digest review for the whole list on this same
 * page. Astro's router would move a same-page hash with a bare pushState
 * (no `hashchange`), so the host would never drop the review: claim the click
 * and assign the hash for real, announcing it by hand if it is unchanged.
 */
function leaveReview(event: MouseEvent<HTMLAnchorElement>) {
  const before = window.location.hash;
  if (!claimSamePageHashClick(event, event.currentTarget.getAttribute('href') ?? '')) return;
  if (window.location.hash === before) window.dispatchEvent(new HashChangeEvent('hashchange'));
}

function tomorrowNineLocal(): Date {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d;
}

export function WispConcernsPanel({
  grantId,
  threadId,
  crossOrg = false,
  title,
  onLoaded,
  refreshKey = 0,
  reviewConcernIds = null,
}: {
  grantId: string;
  threadId: string;
  /** List the whole grant, ignoring the org switcher (the thread page); the sidebar keeps the ambient narrowing. */
  crossOrg?: boolean;
  /** Replaces the panel's own title (the Wisp home heads the section itself). */
  title?: string;
  /**
   * Every committed load, so a host can keep its own counts in step (W08 home
   * "needs you"): the rows and the server's count (#12946), null when the
   * response had no readable one.
   */
  onLoaded?: (concerns: Concern[], needsYouCount: WispNeedsYouCount | null) => void;
  /** Bumped by the host to reload (the thread page, when the grant's status changes — #10104). */
  refreshKey?: number;
  /**
   * #12956: a digest's Open (`#review=<ids>`, read by the host): these concerns
   * are listed first, in this order, under their own heading. The ids only
   * pick from what the server already returned for the grant.
   */
  reviewConcernIds?: readonly string[] | null;
}) {
  const { t } = useTranslation('ai');
  const { can } = usePermissions();
  const organizations = useOrgStore((s) => s.organizations);
  const organizationsLoaded = useOrgStore((s) => s.organizationsLoaded);
  const orgNames = useMemo(() => new Map((organizations ?? []).map((o) => [o.id, o.name])), [organizations]);
  const [concerns, setConcerns] = useState<Concern[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [snoozeMenuId, setSnoozeMenuId] = useState<string | null>(null);
  // Outlive this panel: the rail is taken down while the dock is open.
  const drafts = useWispConcernDrafts();
  const { sending } = drafts;
  const [rereading, setRereading] = useState(false);
  const busy = sending !== null || rereading;
  // Discuss needs a live conversation to bring the concern into: the chat in
  // Wisp mode on this grant. Each row's button is told so (`grantLive`), so it
  // asks the server nothing per row and never falls back to plain AI.
  const chatOnThisGrant = useAiStore((s) => s.wisp?.grantId === grantId && s.wisp.status === 'active');

  // Only the newest load may commit (grant switch, filter flip, unmount).
  const loadToken = useRef(0);
  // A ref so an inline callback from the host never re-triggers the load.
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const load = useCallback(async () => {
    const token = ++loadToken.current;
    try {
      const statuses = showAll ? ALL : LIVE;
      const { concerns: next, needsYouCount } = crossOrg
        ? await loadWispConcerns(grantId, statuses, { crossOrg: true })
        : await loadWispConcerns(grantId, statuses);
      if (token !== loadToken.current) return;
      setConcerns(next);
      dropSettledConcernDrafts(next);
      setLoadFailed(false);
      onLoadedRef.current?.(next, needsYouCount);
    } catch (err) {
      console.error('[WispConcernsPanel] loading concerns failed', err);
      if (token === loadToken.current) setLoadFailed(true);
    } finally {
      if (token === loadToken.current) setLoaded(true);
    }
  }, [grantId, showAll, crossOrg]);

  useEffect(() => {
    void load();
    return () => { loadToken.current++; };
  }, [load, threadId, refreshKey]);

  useEffect(() => {
    // Adopt the deep link after mount (SSR-safe: the fragment never reaches the server; #2421).
    const onHash = () => setSelectedId(readHashId());
    onHash();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // A nudge or digest link can outlive its concern's live status (resolved or
  // dismissed meanwhile): widen to every status once so the row shows its
  // outcome, rather than the link selecting nothing (W06 review focus 3).
  const reviewKey = reviewConcernIds?.join(',') ?? '';
  const linkedKey = [selectedId ?? '', reviewKey].join('|');
  const widenedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!loaded || loadFailed || showAll || widenedFor.current === linkedKey) return;
    const linked = [...(selectedId ? [selectedId] : []), ...(reviewKey ? reviewKey.split(',') : [])];
    if (linked.every((id) => concerns.some((c) => c.id === id))) return;
    widenedFor.current = linkedKey;
    setShowAll(true);
  }, [loaded, loadFailed, showAll, selectedId, reviewKey, linkedKey, concerns]);

  // The hash is read-only here: `#concern=<id>` deep-links IN (w00), but this
  // panel lives in the global sidebar, so writing the hash would clobber the
  // host page's own hash state (DeviceDetails tabs, list selections).
  const select = (id: string) => {
    setSelectedId((current) => (current === id ? null : id));
  };

  // An action that the panel before this one sent has been answered: that one can no longer show what became of it.
  const ownAction = useRef(false);
  const wasSending = useRef(sending);
  useEffect(() => {
    if (wasSending.current && !sending) {
      if (!ownAction.current) void load();
      ownAction.current = false;
    }
    wasSending.current = sending;
  }, [sending, load]);

  const run = async (id: string, action: () => Promise<void>, onDone?: () => void) => {
    if (busy) return;
    ownAction.current = true;
    useWispConcernDrafts.setState({ sending: id });
    try {
      await action();
      onDone?.();
      // Answered: a panel that replaces this one need not wait for this read.
      setRereading(true);
      useWispConcernDrafts.setState({ sending: null });
      await load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('wispConcerns.actionFailed') }); // ActionError already toasted
    } finally {
      useWispConcernDrafts.setState((now) => (now.sending === id ? { sending: null } : now));
      setRereading(false);
    }
  };

  const snooze = (id: string, until: Date) =>
    run(id, () => snoozeWispConcern(id, grantId, until), () => setSnoozeMenuId(null));

  // W06 Task 16 (w00 A34): the server's recipient lands on the row at once;
  // the refetch that follows confirms it.
  const giveFeedback = (id: string, useful: boolean, note?: string) =>
    run(id, async () => {
      try {
        const recipient = note === undefined
          ? await feedbackWispConcern(id, grantId, useful)
          : await feedbackWispConcern(id, grantId, useful, note);
        if (recipient) setConcerns((list) => list.map((c) => (c.id === id ? { ...c, recipient } : c)));
      } catch (err) {
        // 409 = already answered (another tab, the phone): runAction toasted the
        // server's message; finish normally so the editor closes and the refetch
        // shows the recorded choice instead of buttons that can only 409 again.
        if (err instanceof ActionError && err.status === 409) return;
        throw err;
      }
    }, () => dropConcernDraft('note', id));

  /**
   * W02 (#12956): the card's one sentence about its proposal. A done proposal
   * says whether the fix held; a not-run one says why the approved fix was not
   * run (a reason this build does not know still says nothing was sent). The
   * action is in a person's words (#12978); an older API sends no label, so
   * the target summary stands in.
   */
  const proposalSentence = (p: ConcernProposal): string => {
    const target = p.actionLabel ?? p.targetSummary;
    const a = p.attempt;
    // W03b (plan D11): a proposal Wisp's policy decided says what became of the attempt.
    if (a) {
      const said = wispAttemptSentence(t, a, {
        state: p.state === 'accepted' ? 'in_progress' : p.state === 'done' ? 'done' : p.state === 'failed' ? 'failed' : 'other',
        verification: p.verification,
        target,
      });
      if (said) return said;
      // An attempt not yet confirmed by a device result never reads as done, whatever the row says.
      if (a.phase === 'authorized') return t('wispConcerns.proposal.attempt.inProgress');
    }
    if (p.state === 'done' && p.verification) {
      return t(/* i18n-dynamic */ `wispConcerns.proposal.verification.${p.verification}`, { target });
    }
    if (p.state === 'not_run') {
      return t(/* i18n-dynamic */ `wispConcerns.proposal.not_run.${p.notRun ?? 'other'}`, { target });
    }
    return t(/* i18n-dynamic */ `wispConcerns.proposal.${p.state}`, { target });
  };

  const renderFeedback = (c: Concern) => {
    const r = c.recipient;
    if (!r) return null;
    // A recorded answer outlives the nudge counter: recordFeedback resets
    // nudgeCount to 0, so check feedback before the "was it nudged" gate.
    if (r.feedback) {
      return (
        <p className="mt-1 pl-3.5 text-[11px] text-muted-foreground" data-testid={`wisp-concern-feedback-given-${c.id}`}>
          {r.feedback === 'useful' ? t('wispConcerns.feedbackGivenUseful') : t('wispConcerns.feedbackGivenNotUseful')}
        </p>
      );
    }
    if (r.nudgeCount <= 0) return null;
    const noting = drafts.open.note === c.id;
    const note = drafts.text.note[c.id] ?? '';
    return (
      <div className="mt-1.5 space-y-1 pl-3.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid={`wisp-concern-useful-${c.id}`}
            disabled={busy}
            onClick={() => void giveFeedback(c.id, true)}
            className="flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] hover:bg-muted disabled:opacity-50"
          >
            <ThumbsUp className="h-3 w-3" aria-hidden="true" />
            {t('wispConcerns.useful')}
          </button>
          <button
            type="button"
            data-testid={`wisp-concern-not-useful-${c.id}`}
            aria-expanded={noting}
            disabled={busy}
            onClick={() => toggleConcernDraft('note', c.id)}
            className="flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] hover:bg-muted disabled:opacity-50"
          >
            <ThumbsDown className="h-3 w-3" aria-hidden="true" />
            {t('wispConcerns.notUseful')}
          </button>
        </div>
        {noting && (
          <div className="flex items-center gap-1">
            <input
              type="text"
              data-testid={`wisp-concern-feedback-note-${c.id}`}
              value={note}
              readOnly={sending === c.id}
              maxLength={CONCERN_FEEDBACK_NOTE_MAX}
              placeholder={t('wispConcerns.feedbackNotePlaceholder')}
              aria-label={t('wispConcerns.feedbackNotePlaceholder')}
              onChange={(e) => typeConcernDraft('note', c.id, e.target.value)}
              className="min-w-0 flex-1 rounded border bg-background px-2 py-0.5 text-xs"
            />
            <button
              type="button"
              data-testid={`wisp-concern-feedback-send-${c.id}`}
              disabled={busy}
              onClick={() => void giveFeedback(c.id, false, note)}
              className="rounded bg-primary px-2 py-0.5 text-[11px] text-primary-foreground disabled:opacity-50"
            >
              {t('wispConcerns.feedbackSend')}
            </button>
          </div>
        )}
      </div>
    );
  };

  // #12956: the digest's concerns, in the digest's order; the rest group below.
  const reviewed = useMemo(() => {
    if (!reviewKey) return [];
    const byId = new Map(concerns.map((c) => [c.id, c]));
    return reviewKey.split(',').flatMap((id) => byId.get(id) ?? []);
  }, [concerns, reviewKey]);

  // #12946: the children of an open rollup parent are listed under it, not
  // beside it: the same rule (@breeze/shared foldedUnderRollup) the brief and
  // the server's count use. A reviewed child stays in the review list.
  const { folded, childrenOf } = useMemo(() => {
    const reviewedIds = new Set(reviewed.map((c) => c.id));
    const foldedIds = foldedUnderRollup(concerns);
    const byId = new Map(concerns.map((c) => [c.id, c]));
    const kids = new Map<string, Concern[]>();
    for (const c of concerns) {
      if (c.childConcernIds.length === 0) continue;
      const shown = c.childConcernIds.flatMap((id) => {
        const child = byId.get(id);
        return child && foldedIds.has(id) && !reviewedIds.has(id) ? [child] : [];
      });
      if (shown.length > 0) kids.set(c.id, shown);
    }
    return { folded: foldedIds, childrenOf: kids };
  }, [concerns, reviewed]);

  const grouped = useMemo(() => {
    const reviewedIds = new Set(reviewed.map((c) => c.id));
    const rest = concerns.filter((c) => !reviewedIds.has(c.id) && !folded.has(c.id));
    return SEVERITY_ORDER
      // Within a severity, approvals first: they block work (W08 needsYouOrder).
      .map((severity) => ({ severity, items: needsYouOrder(rest.filter((c) => c.severity === severity)) }))
      .filter((g) => g.items.length > 0);
  }, [concerns, reviewed, folded]);

  const renderRow = (c: Concern) => {
    const expanded = selectedId === c.id;
    const live = c.status === 'open' || c.status === 'snoozed';
    const resolving = drafts.open.outcome === c.id;
    const outcome = drafts.text.outcome[c.id] ?? '';
    const snoozedUntil = c.recipient?.snoozedUntil ? new Date(c.recipient.snoozedUntil) : null;
    const quiet = live && snoozedUntil && snoozedUntil.getTime() > Date.now() ? snoozedUntil : null;
    const created = new Date(c.createdAt);
    // Discuss brings the concern into the conversation: the subject is linked
    // to the thread and the composer is prefilled, nothing is sent. A subject
    // with no linkable record (an incident, an integration, a readiness note)
    // has nothing to link.
    const entityKind = chatOnThisGrant ? CONCERN_KIND_TO_ENTITY_KIND[c.subject.kind] : undefined;
    const label = discussLabel(c.summary);
    const knownOrgName = c.orgId ? orgNames.get(c.orgId) : undefined;
    // Not in the list is "another organization" only once there is a list.
    const orgName = c.orgId === null
      ? t('wispConcerns.severalOrgs')
      : knownOrgName ?? (organizationsLoaded ? t('aiConversationMove.anotherOrg') : null);
    const record = c.outcome === SUBJECT_GONE ? undefined : SUBJECT_RECORD[c.subject.kind];
    // #12956: what became of Wisp's proposal. "Review approval" only while a
    // person is asked AND the server still hands out the approval link (it
    // withholds it for another org's intent or a partner-level concern).
    const proposal = parseConcernProposal(c.proposal);
    // An attempt means a request is no longer live: no link to approve it, whatever else the wire says.
    const approvalIntentId = proposal?.state === 'awaiting_approval' && !proposal.attempt ? c.approvalIntentId : null;
    const shownVerification = proposal?.attempt?.phase === 'unconfirmed' ? null : (proposal?.verification ?? null);
    return (
      <li
        key={c.id}
        data-testid="wisp-concern-row"
        data-concern-id={c.id}
        className={`rounded border px-2 py-1.5 ${expanded ? 'border-primary bg-primary/5' : ''}`}
      >
        <button
          type="button"
          data-testid={`wisp-concern-select-${c.id}`}
          aria-expanded={expanded}
          onClick={() => select(c.id)}
          className="flex w-full items-start gap-1.5 text-left"
        >
          <span className={`mt-1 h-2 w-2 shrink-0 rounded-full ${SEVERITY_DOT[c.severity]}`} aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="mr-1.5 rounded bg-muted px-1 py-0.5 text-[10px] font-medium uppercase text-muted-foreground" data-testid="wisp-concern-subject">
              {t(/* i18n-dynamic */ `wispConcerns.subject.${c.subject.kind}`)}
            </span>
            <span className={expanded ? 'whitespace-pre-wrap break-words' : 'line-clamp-2 break-words'}>{c.summary}</span>
          </span>
        </button>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 pl-3.5 text-[11px] text-muted-foreground">
          {orgName && (
            <span className="min-w-0 max-w-full" data-testid="wisp-concern-org">
              {c.orgId && knownOrgName && can('organizations', 'read')
                ? <EntityLink kind="org" id={c.orgId} name={knownOrgName} tone="muted" />
                : orgName}
            </span>
          )}
          {record && can(record.resource, 'read') && (
            <EntityLink
              kind={record.kind}
              id={c.subject.id}
              name={t(/* i18n-dynamic */ `wispConcerns.openSubject.${c.subject.kind}`)}
              testId={`wisp-concern-open-${c.id}`}
            />
          )}
          <span>{formatRelativeTime(created)}</span>
          {!live && <span data-testid="wisp-concern-status">{t(/* i18n-dynamic */ `wispConcerns.${c.status}`)}</span>}
          {quiet && (
            <span data-testid="wisp-concern-quiet">{t('wispConcerns.quietUntil', { when: formatDateTime(quiet) })}</span>
          )}
          {c.recipient?.digestOnly && <span data-testid="wisp-concern-digest">{t('wispConcerns.digestOnly')}</span>}
        </div>
        {expanded && c.outcome && (
          <p className="mt-1 pl-3.5 text-[11px]" data-testid={`wisp-concern-outcome-text-${c.id}`}>{c.outcome}</p>
        )}
        {proposal && (
          <div
            className="mt-1 pl-3.5 text-[11px]"
            data-testid={`wisp-concern-proposal-${c.id}`}
            data-state={proposal.state}
            data-not-run={proposal.notRun ?? undefined}
            data-attempt={proposal.attempt?.phase}
          >
            <span className="break-words" data-testid={`wisp-concern-proposal-text-${c.id}`}>
              {shownVerification ? (
                <span data-testid={`wisp-concern-verification-${c.id}`} data-verification={shownVerification}>
                  {proposalSentence(proposal)}
                </span>
              ) : (
                proposalSentence(proposal)
              )}
            </span>
            {proposal.state === 'refused' && proposal.refusal && (
              <span className="block text-muted-foreground" data-testid={`wisp-concern-proposal-reason-${c.id}`}>
                {t('wispConcerns.proposal.notSent', {
                  reason: t(/* i18n-dynamic */ `wispConcerns.proposal.refusal.${proposal.refusal}`),
                })}
              </span>
            )}
          </div>
        )}
        {approvalIntentId && (
          <a
            href={`/approvals#intent-${encodeURIComponent(approvalIntentId)}`}
            // The panel can be open on /approvals itself (#12476).
            onClick={(event) => {
              claimSamePageHashClick(event, event.currentTarget.getAttribute('href') ?? '');
            }}
            data-testid={`wisp-concern-approval-${c.id}`}
            className="mt-1 ml-3.5 inline-block text-[11px] font-medium text-primary underline-offset-2 hover:underline"
          >
            {t('wispConcerns.reviewApproval')}
          </a>
        )}
        {c.signature?.startsWith('wisp-readiness:') && typeof c.evidence.href === 'string' && safeActivityHref(c.evidence.href) && (
          <a
            href={safeActivityHref(c.evidence.href) as string}
            onClick={(event) => claimSamePageHashClick(event)}
            data-testid={`wisp-concern-link-${c.id}`}
            className="mt-1 ml-3.5 inline-block text-[11px] font-medium text-primary underline-offset-2 hover:underline"
          >
            {t('wispConcerns.openLink')}
          </a>
        )}
        {proposal?.attempt?.phase === 'unconfirmed' && (
          <WispConcernAcknowledge
            concernId={c.id}
            orgId={c.orgId}
            intentId={proposal.intentId}
            target={proposal.actionLabel ?? proposal.targetSummary}
            onAcknowledged={() => void load()}
          />
        )}
        {renderFeedback(c)}
        {live && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1 pl-3.5">
            <div className="relative">
              <button
                type="button"
                data-testid={`wisp-concern-snooze-${c.id}`}
                aria-expanded={snoozeMenuId === c.id}
                disabled={busy}
                onClick={() => setSnoozeMenuId(snoozeMenuId === c.id ? null : c.id)}
                className="rounded border px-1.5 py-0.5 text-[11px] hover:bg-muted disabled:opacity-50"
              >
                {t('wispConcerns.snooze')}
              </button>
              {snoozeMenuId === c.id && (
                <div className="absolute left-0 z-10 mt-1 flex w-40 flex-col rounded border bg-popover p-1 shadow-md" data-testid={`wisp-concern-snooze-menu-${c.id}`}>
                  <button type="button" data-testid={`wisp-concern-snooze-1h-${c.id}`} className="rounded px-2 py-1 text-left text-[11px] hover:bg-muted"
                    onClick={() => void snooze(c.id, new Date(Date.now() + 3600_000))}>
                    {t('wispConcerns.snoozeOneHour')}
                  </button>
                  <button type="button" data-testid={`wisp-concern-snooze-tomorrow-${c.id}`} className="rounded px-2 py-1 text-left text-[11px] hover:bg-muted"
                    onClick={() => void snooze(c.id, tomorrowNineLocal())}>
                    {t('wispConcerns.snoozeTomorrow')}
                  </button>
                  <button type="button" data-testid={`wisp-concern-snooze-week-${c.id}`} className="rounded px-2 py-1 text-left text-[11px] hover:bg-muted"
                    onClick={() => void snooze(c.id, new Date(Date.now() + 7 * 86_400_000))}>
                    {t('wispConcerns.snoozeWeek')}
                  </button>
                </div>
              )}
            </div>
            <button
              type="button"
              data-testid={`wisp-concern-dismiss-${c.id}`}
              disabled={busy}
              onClick={() => void run(c.id, () => dismissWispConcern(c.id, grantId), () => dropConcernDrafts(c.id))}
              className="rounded border px-1.5 py-0.5 text-[11px] hover:bg-muted disabled:opacity-50"
            >
              {t('wispConcerns.dismiss')}
            </button>
            <button
              type="button"
              data-testid={`wisp-concern-resolve-${c.id}`}
              aria-expanded={resolving}
              disabled={busy}
              onClick={() => toggleConcernDraft('outcome', c.id)}
              className="rounded border px-1.5 py-0.5 text-[11px] hover:bg-muted disabled:opacity-50"
            >
              {t('wispConcerns.resolve')}
            </button>
            {entityKind && (
              <WispTalkButton
                kind={entityKind}
                id={c.subject.id}
                orgId={c.orgId}
                label={label}
                draft={t('wispConcerns.discussDraft', { summary: label })}
                text={t('wispConcerns.discuss')}
                size="xs"
                align="left"
                grantLive
                testId={`wisp-concern-discuss-${c.id}`}
              />
            )}
          </div>
        )}
        {live && resolving && (
          <div className="mt-1.5 space-y-1 pl-3.5">
            <textarea
              data-testid={`wisp-concern-outcome-${c.id}`}
              value={outcome}
              readOnly={sending === c.id}
              maxLength={OUTCOME_MAX}
              rows={2}
              placeholder={t('wispConcerns.resolveOutcomePlaceholder')}
              onChange={(e) => typeConcernDraft('outcome', c.id, e.target.value)}
              className="w-full rounded border bg-background px-2 py-1 text-xs"
            />
            <button
              type="button"
              data-testid={`wisp-concern-resolve-submit-${c.id}`}
              disabled={busy || !outcome.trim()}
              onClick={() => void run(c.id, () => resolveWispConcern(c.id, grantId, outcome.trim()), () => dropConcernDrafts(c.id))}
              className="rounded bg-primary px-2 py-0.5 text-[11px] text-primary-foreground disabled:opacity-50"
            >
              {t('wispConcerns.resolveSubmit')}
            </button>
          </div>
        )}
        {childrenOf.has(c.id) && (
          <ul className="mt-1.5 space-y-1 border-l pl-2" data-testid={`wisp-concern-children-${c.id}`}>
            {childrenOf.get(c.id)!.map(renderRow)}
          </ul>
        )}
      </li>
    );
  };

  return (
    <div className="space-y-2 border-b px-4 py-2 text-xs" data-testid="wisp-concerns">
      <div className="flex items-center justify-between">
        <span className="font-medium">{title ?? t('wispConcerns.title')}</span>
        <button
          type="button"
          data-testid="wisp-concerns-filter"
          aria-pressed={showAll}
          onClick={() => setShowAll((v) => !v)}
          className="text-[11px] text-muted-foreground hover:text-foreground"
        >
          {showAll ? t('wispConcerns.showLive') : t('wispConcerns.showAll')}
        </button>
      </div>
      {loadFailed ? (
        <p className="text-destructive" data-testid="wisp-concerns-load-error">{t('wispConcerns.loadFailed')}</p>
      ) : loaded && concerns.length === 0 ? (
        <p className="text-muted-foreground" data-testid="wisp-concerns-empty">{t('wispConcerns.empty')}</p>
      ) : (
        <>
          {reviewed.length > 0 && (
            <section className="space-y-1" data-testid="wisp-concerns-review">
              <h4 className="text-[10px] font-semibold uppercase text-muted-foreground" data-testid="wisp-concerns-review-heading">
                {t('wispConcerns.review.heading')}
              </h4>
              <ul className="space-y-1">{reviewed.map(renderRow)}</ul>
              <a
                href={NEEDS_YOU_HASH}
                onClick={leaveReview}
                data-testid="wisp-concerns-review-see-all"
                className="inline-block text-[11px] font-medium text-primary underline-offset-2 hover:underline"
              >
                {t('wispConcerns.review.seeAll')}
              </a>
            </section>
          )}
          {grouped.map((g) => (
            <section key={g.severity} className="space-y-1" data-testid={`wisp-concerns-group-${g.severity}`}>
              <h4 className="text-[10px] font-semibold uppercase text-muted-foreground">
                {t(/* i18n-dynamic */ `wispConcerns.severity.${g.severity}`)}
              </h4>
              <ul className="space-y-1">{g.items.map(renderRow)}</ul>
            </section>
          ))}
        </>
      )}
    </div>
  );
}

export default WispConcernsPanel;
