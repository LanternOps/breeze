import { Job, Queue, Worker } from 'bullmq';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import {
  isConnectedMailboxSnapshotCurrent,
  listConnectedMailboxes,
  updateDeltaCursor,
  resetDeltaCursor,
  seedDeltaFloor,
  recordTransientPollFailure,
  recordPollAttempt,
  releasePollAttempt,
  setConnectedMailboxStatus,
  listConnectedGmailMailboxes,
  isConnectedGmailMailboxCurrent,
  getConnectedGmailMailboxOrgId,
  seedGmailCursor,
  updateHistoryCursor,
  setGmailMailboxStatus,
  listConnectedImapMailboxes,
  isConnectedImapMailboxCurrent,
  seedImapCursor,
  updateImapCursor,
  setImapMailboxStatus,
  recordImapTransientPollFailure,
  type ConnectedGmailMailbox,
  type GmailMailboxSnapshot,
  type ConnectedImapMailbox,
  type ImapMailboxSnapshot,
} from '../services/ticketMailbox/connectionService';
import { getMailboxToken } from '../services/ticketMailbox/mailboxToken';
import {
  MAILBOX_PLATFORM_NOT_CONFIGURED_REASON,
  MAILBOX_VERIFICATION_FAILED,
  MailboxPlatformNotConfiguredError,
} from '../services/ticketMailbox/mailboxErrors';
import {
  classifyGraphPollError,
  GraphSweepBudgetError,
  isDeltaCursorExpired,
  listInboxDelta,
  markRead,
} from '../services/ticketMailbox/graphMailClient';
import { normalizeGraphMessage } from '../services/ticketMailbox/normalizeGraphMessage';
import { evaluateTrustedArc, type ArcEvaluation } from '../services/ticketMailbox/arcSeal';

/** How long a message whose trusted sealer's key could not be fetched waits for a
 * retry before it goes to quarantine like any other unverified mail. */
const ARC_RETRY_WINDOW_MS = 60 * 60 * 1000;

function isWithinArcRetryWindow(receivedDateTime: string | undefined): boolean {
  const received = receivedDateTime ? Date.parse(receivedDateTime) : Number.NaN;
  return Number.isFinite(received) && Date.now() - received < ARC_RETRY_WINDOW_MS;
}
import {
  getStartHistoryId,
  listInboxChanges,
  forEachInboxPageSince,
  getFullMessage,
  classifyGmailError,
  GmailHistoryExpiredError,
} from '../services/ticketMailbox/googleMailboxClient';
import { normalizeGmailMessage, isAddressedToMailbox } from '../services/ticketMailbox/normalizeGmailMessage';
import { getImapDestination } from '../services/ticketMailbox/imapDestination';
import { pollImapMailbox, ImapPollError, type ImapPollResult } from '../services/ticketMailbox/imapPollClient';
import {
  normalizeImapMessage,
  isAddressedToImapMailbox,
  parseImapMessageSource,
  MAX_IMAP_MESSAGE_BYTES,
} from '../services/ticketMailbox/normalizeImapMessage';
import { decryptSecret } from '../services/secretCrypto';
import { columnAad, encryptedColumnRegistry } from '../services/encryptedColumnRegistry';
import { getInboundMailboxSession } from '../services/googleClient';
import type { gmail_v1 } from '@googleapis/gmail';
import { loadGoogleConnection, decryptConnectionKey } from '../services/googleHelpers';
import { runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { acceptInboundEmail } from '../services/inboundEmail/intake';
import { runInboundIntakePass } from '../services/inboundEmail/intakeRun';
import type { NormalizedInboundEmail } from '../services/inboundEmail/types';
import { attachWorkerObservability } from './workerObservability';

const QUEUE_NAME = 'ticket-mailbox-poll';
const SWEEP_INTERVAL_MS = 90 * 1000;
const SWEEP_JOB_ID = 'ticket-mailbox-poll-sweep';

/**
 * Total Graph time for one sweep's Microsoft 365 pass: two thirds of the sweep
 * interval (#8308). Every mailbox's Graph calls share this one deadline, and no
 * mailbox is started once too little of it is left. It bounds Graph time and
 * when new mailboxes start, not the whole pass: the local work after a page
 * (storing the mail, generation rechecks, cursor write) stays outside it and is bounded
 * by the per-sweep page cap, as before.
 */
export const GRAPH_POLL_PASS_BUDGET_MS = Math.floor((SWEEP_INTERVAL_MS * 2) / 3);

/**
 * A mailbox is only started with at least this much of the pass left. With less,
 * it would mostly spend its share on the token request, so it is left for the
 * next sweep instead, where it goes first (it was not stamped as attempted).
 */
export const GRAPH_POLL_MIN_MAILBOX_START_MS = Math.floor(GRAPH_POLL_PASS_BUDGET_MS / 4);

/**
 * A mailbox whose delta read the pass deadline ends before the first page counts
 * a transient failure only when it was given at least this much of the pass
 * (#8308). With less, it started late because earlier mailboxes used the pass,
 * so the miss says nothing about this mailbox's health: it is logged as deferred
 * and its attempt stamp is cleared, so the next sweep starts it first with the
 * whole pass, and a failure then does count. Keeping the stamp instead would put
 * it back in the same late slot every sweep, never polled and never counted.
 */
export const GRAPH_POLL_FAIR_SHARE_MS = Math.floor(GRAPH_POLL_PASS_BUDGET_MS / 2);

/**
 * A mailbox stamped this recently is skipped (#8308), so two overlapping sweeps
 * do not both start the same mailbox within this window. It is a short claim,
 * not a lease: no sweep releases it, and a mailbox whose Graph work runs longer
 * than this can be started again by an overlapping sweep. That duplicate is
 * safe, as it was before this change: cursor writes are compare-and-swap
 * (#8400) and inbound processing dedups by provider message id. The window is
 * the gap between the pass deadline and the next sweep, which is shorter than
 * the time between two back-to-back sweeps reaching the same mailbox (the last
 * mailbox a pass starts is stamped at least GRAPH_POLL_MIN_MAILBOX_START_MS
 * before its deadline), so sequential sweeps never hit it.
 */
export const GRAPH_POLL_ATTEMPT_CLAIM_MS = SWEEP_INTERVAL_MS - GRAPH_POLL_PASS_BUDGET_MS;

type SweepJobData = { type: 'sweep' };

/**
 * Clears the attempt stamp of a mailbox this sweep stamped but did not get to
 * poll (#8308), so it goes first next sweep. If the clear itself fails, the
 * mailbox keeps a fresh stamp and could land in the same late slot again, so
 * count a transient failure instead: then it shows on the mailbox's health
 * rather than going unpolled while reading healthy. Returns whether the stamp
 * was cleared.
 */
async function releaseOrCount(c: Awaited<ReturnType<typeof listConnectedMailboxes>>[number]): Promise<boolean> {
  try {
    return await releasePollAttempt(c);
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    await recordTransientPollFailure(c, new Date()).catch((countErr: unknown) => {
      captureException(countErr instanceof Error ? countErr : new Error(String(countErr)));
    });
    return false;
  }
}

/** Process one mailbox end-to-end. Graph I/O runs outside any DB context. */
async function sweepOne(
  c: Awaited<ReturnType<typeof listConnectedMailboxes>>[number],
  passDeadlineAt: number,
): Promise<void> {
  if (!c.tenantId) return;

  // A fresh delta returns the whole inbox, so a row with neither a cursor nor a
  // floor must get a floor before Graph is read, or that read is the import #10863
  // is about. A failed write throws to the per-mailbox handler, with no Graph read.
  let floor = c.eligibleAfter;
  let baselineCompletedAt = c.baselineCompletedAt;
  if (c.deltaLink === null && floor === null) {
    const seeded = await seedDeltaFloor(c, new Date());
    if (!seeded) {
      // Benign when it is a race (another sweep seeded it, or the generation
      // changed); the next sweep re-reads the row. Logged so a row that keeps
      // missing is visible rather than reading healthy and never polling.
      console.info('[mailboxPoll] connect floor not seeded; skipped this sweep', { id: c.id });
      return;
    }
    floor = seeded.eligibleAfter;
    baselineCompletedAt = seeded.baselineCompletedAt;
  }
  // No floor from here on means a row that already has a cursor from before the
  // floor existed: it polls exactly as it did (#10863).
  const baselineOpen = floor !== null && baselineCompletedAt === null;
  // Graph reports receivedDateTime in whole seconds while the floor has
  // milliseconds, so compare at the second: mail from the floor's own second is new.
  const floorMs = floor ? Math.floor(floor.getTime() / 1000) * 1000 : null;

  // The pass deadline bounds this mailbox's Graph calls in this sweep (#8308),
  // shared by the delta read and the mark-read calls. It is never later than
  // GRAPH_POLL_SWEEP_BUDGET_MS from now, because the pass budget is shorter.
  // Storing the mail and the generation rechecks are local Redis/DB work and are not
  // bounded by it.
  const deadlineAt = passDeadlineAt;
  const startedAt = Date.now();
  let token: string;
  let page: Awaited<ReturnType<typeof listInboxDelta>>;
  try {
    token = await getMailboxToken(c.tenantId);
    page = await listInboxDelta(token, c.mailboxAddress, c.deltaLink, { deadlineAt });
  } catch (err) {
    const status = (err as { status?: number }).status;
    // Only a stored cursor can expire. The same answer to a fresh delta request has
    // nothing to clear, and treating it as expired would retry it every sweep with
    // nothing recorded, so it is classified like any other refusal below.
    if (c.deltaLink !== null && isDeltaCursorExpired(err)) {
      const reset = await resetDeltaCursor(c, c.deltaLink);
      console.warn('[mailboxPoll] delta token expired; cursor cleared for a re-walk', {
        id: c.id,
        status,
        graphCode: (err as { graphCode?: string }).graphCode,
        reset,
      });
      return;
    }

    const kind = classifyGraphPollError(err);
    if (err instanceof GraphSweepBudgetError && deadlineAt - startedAt < GRAPH_POLL_FAIR_SHARE_MS) {
      const released = await releaseOrCount(c);
      console.warn('[mailboxPoll] pass deadline reached before the first page; deferred to the next sweep', {
        id: c.id,
        shareMs: deadlineAt - startedAt,
        released,
        limit: 'pass_deadline',
      });
      return;
    }
    if (kind === 'transient') {
      // Leave the mailbox 'connected' so the next sweep retries. Marking it
      // 'error' would drop it from polling until a manual reconnect (#8299).
      // Count the failure on the connection so a mailbox failing for hours does
      // not read as healthy (#8308); the error text itself stays in this log.
      const failures = await recordTransientPollFailure(c, new Date());
      console.warn('[mailboxPoll] transient Graph failure; will retry next sweep', {
        id: c.id,
        status,
        consecutiveFailures: failures,
        err: err instanceof Error ? err.message : err,
        // Say so when the pass deadline ended it, not Graph (#8308).
        ...(err instanceof GraphSweepBudgetError ? { limit: 'pass_deadline' } : {}),
      });
      return;
    }

    const next = kind === 'reauth' ? 'reauth_required' : 'error';
    // Raw, unsanitized text (do not prefix with MAILBOX_VERIFICATION_FAILED,
    // 'Mailbox verification failed' — connectionService.ts's listMailboxConnections
    // only exposes lastError to the client when it has that exact prefix, to
    // keep this poller's error text server-side-only; #6192).
    // The one failure an admin can fix from the UI gets our own sanitized
    // reason, which is the only lastError text the list route exposes.
    await setConnectedMailboxStatus(
      c,
      next,
      err instanceof MailboxPlatformNotConfiguredError
        ? `${MAILBOX_VERIFICATION_FAILED}: ${MAILBOX_PLATFORM_NOT_CONFIGURED_REASON}`
        : err instanceof Error ? err.message : 'poll failed',
    );
    return;
  }

  let lastMessageAt: Date | null = null;
  let markReadSkipped = 0;
  const arcCounts: Partial<Record<ArcEvaluation['status'], number>> = {};
  let beforeFloor = 0;
  const noUsableTime: string[] = [];
  try {
    // The token from the delta read is reused: getMailboxToken only returns a
    // token with more than five minutes left, which outlasts the sweep budget,
    // so a second token request (and an unrecorded token outage) is not needed.
    // Graph I/O may outlive a reconnect/disable. Revalidate the exact generation
    // immediately before producing any external side effects.
    if (!await isConnectedMailboxSnapshotCurrent(c)) return;
    // Oldest first, so that a first mail is stored before the reply to it; a message
    // with no usable time goes last.
    const receivedMs = (m: { receivedDateTime?: string }) => Date.parse(m.receivedDateTime ?? '') || Infinity;
    for (const msg of [...page.messages].sort((a, b) => receivedMs(a) - receivedMs(b))) {
      if (floorMs !== null) {
        // A removal carries only an id; there is nothing to import or to count.
        if (msg['@removed']) continue;
        // On every round, not only the first: delta reports old mail again when
        // someone reads, flags or moves it. It is not stored and not marked read, so mail
        // already in the inbox stays exactly as it was (#10863). Mail newer than
        // the floor falls through, including what arrived during the baseline walk.
        const received = msg.receivedDateTime ? Date.parse(msg.receivedDateTime) : Number.NaN;
        // No usable time cannot be shown to be new, so it is not imported: that
        // costs one message, named in the log and reported below, where the other
        // direction creates tickets and autoresponses for old mail. Graph always
        // returns receivedDateTime for a message, so this is not expected to happen.
        // Nor is it shown to be old, so it stays out of the baseline count.
        if (Number.isNaN(received)) {
          noUsableTime.push(msg.id);
          continue;
        }
        if (received < floorMs) {
          beforeFloor += 1;
          continue;
        }
      }
      const arc = await evaluateTrustedArc(msg.internetMessageHeaders, c.trustedArcSealers, msg.receivedDateTime);
      // Only results that name a sealer: a malformed chain on spam is not a fault.
      if (arc && (arc.status === 'verified' || 'sealer' in arc && arc.sealer)) {
        arcCounts[arc.status] = (arcCounts[arc.status] ?? 0) + 1;
      }
      // The sealer's key could not be fetched. Quarantining would park genuine mail
      // for a DNS blip, so stop here, before this message or the cursor moves, and
      // retry next sweep (ingest dedups what this page already stored). Mail older
      // than the retry window is let through to quarantine, so a sealer whose DNS
      // stays down cannot hold the mailbox, and only a selector that has returned a
      // key before is retried, so a sender cannot hold it with a made-up one (#10862).
      if (arc?.status === 'dns-unavailable' && arc.retryable && isWithinArcRetryWindow(msg.receivedDateTime)) {
        const failures = await recordTransientPollFailure(c, new Date());
        console.warn('[mailboxPoll] trusted ARC sealer key lookup failed; will retry next sweep', {
          id: c.id, sealer: arc.sealer, consecutiveFailures: failures,
        });
        return;
      }
      const normalized = normalizeGraphMessage(msg, c.partnerId, c.mailboxAddress, { arc });
      // Stored when this returns; a throw ends the page with the cursor and the
      // message's read state untouched, so the next sweep lists it again.
      await acceptInboundEmail(normalized, {
        provider: 'm365',
        connectionId: c.id,
        partnerId: c.partnerId,
        tenantId: c.tenantId,
        consentAttemptId: c.consentAttemptId,
      });
      // Storing can overlap a lifecycle disable/re-consent. Recheck the exact
      // generation immediately before the irreversible Microsoft markRead side
      // effect. A stale result also stops this page so no later message or cursor
      // can be produced from the obsolete snapshot.
      if (!await isConnectedMailboxSnapshotCurrent(c)) return;
      // Mark-read is best-effort (a failure is only logged), so once the sweep
      // budget is spent it is skipped rather than holding the sweep (#8308). The
      // message is stored and the cursor still advances.
      if (Date.now() >= deadlineAt) {
        markReadSkipped += 1;
      } else {
        await markRead(token, c.mailboxAddress, msg.id, deadlineAt).catch((e) => {
          // A call the pass deadline cut short is a skip, counted in the summary
          // line with its limit, not a mark-read failure (#8308).
          if (e instanceof GraphSweepBudgetError || Date.now() >= deadlineAt) {
            markReadSkipped += 1;
            return;
          }
          console.warn('[mailboxPoll] mark-read failed', { id: msg.id, err: e instanceof Error ? e.message : e });
        });
      }
      if (msg.receivedDateTime) lastMessageAt = new Date(msg.receivedDateTime);
    }
  } catch (err) {
    console.error('[mailboxPoll] message not stored; cursor not advanced', {
      id: c.id,
      err: err instanceof Error ? err.message : err,
    });
    captureException(err instanceof Error ? err : new Error(String(err)));
    // The mailbox takes in nothing until this message can be stored: count it, so
    // that shows on its card. Best effort, since the database may be what failed.
    await recordTransientPollFailure(c, new Date()).catch(() => {});
    return;
  }

  // A configured sealer none of whose seals verified this sweep is a configuration or
  // DNS fault (a wrong d=, a rotated key), not spam: say so once per sweep.
  if (!arcCounts.verified && ((arcCounts.invalid ?? 0) + (arcCounts['dns-unavailable'] ?? 0)) > 0) {
    console.warn('[mailboxPoll] no seal from a trusted ARC sealer verified this sweep', {
      id: c.id, sealers: c.trustedArcSealers, counts: arcCounts,
    });
  }

  if (markReadSkipped > 0) {
    console.warn('[mailboxPoll] sweep budget spent; left messages unread', { id: c.id, count: markReadSkipped, limit: 'pass_deadline' });
  }
  if (noUsableTime.length > 0) {
    // Graph message ids are opaque; they let the message be found in the mailbox.
    console.warn('[mailboxPoll] messages with no usable receivedDateTime were not imported', {
      id: c.id,
      count: noUsableTime.length,
      messageIds: noUsableTime.slice(0, NO_USABLE_TIME_IDS_LOGGED),
    });
    captureException(new Error('[mailboxPoll] Graph returned messages with no usable receivedDateTime; they were not imported'));
  }

  // A round that did not finish this sweep stores its resumeLink, so the next
  // sweep continues it instead of starting over (#8400).
  const cursor = page.deltaLink ?? page.resumeLink ?? null;
  if (page.resumeLink) {
    console.info('[mailboxPoll] delta round continues next sweep', {
      id: c.id,
      messages: page.messages.length,
      limit: page.resumeReason === 'page_cap' ? 'page_cap' : 'pass_deadline',
    });
  }
  if (cursor) {
    const polledAt = new Date();
    // The stored resumeLink plus the open baseline is the "not finished" state: a
    // later sweep resumes, and only a real deltaLink closes the baseline.
    const completed = page.deltaLink !== null;
    const written = baselineOpen
      ? await updateDeltaCursor(c, c.deltaLink, cursor, polledAt, lastMessageAt ?? polledAt, { skipped: beforeFloor, completed })
      : await updateDeltaCursor(c, c.deltaLink, cursor, polledAt, lastMessageAt ?? polledAt);
    if (!written) {
      // An overlapping sweep advanced the cursor first, or the generation changed;
      // the next sweep re-reads it. Nothing from this round was counted.
      console.info('[mailboxPoll] cursor write lost to another sweep or a lifecycle change', { id: c.id });
    } else if (baselineOpen && completed) {
      console.info('[mailboxPoll] connect baseline finished', { id: c.id, skipped: beforeFloor });
    }
  }
}

/** Most Graph message ids one sweep logs for messages it could not date. */
const NO_USABLE_TIME_IDS_LOGGED = 20;

/** Exported for tests. Reads connections in system context, processes each independently. */
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Process one connected Gmail mailbox. Reads via the org's domain-wide-delegation
 * service account (google_workspace_connections), impersonating the mailbox
 * address; this sweep only READS (the granted scope is gmail.readonly — see
 * googleMailboxClient). googleAccountSub holds the
 * mailbox's immutable Google account sub (captured at connect) and namespaces the
 * dedup key, so an email/alias change does not fracture dedup. Identity is
 * re-verified on EVERY sweep (session.identity().sub vs the stored sub) before any
 * read, so a mid-connected reassignment to a different account is caught here, and
 * a same-Workspace org merge can be a plain repoint instead of a forced reauth.
 */
async function sweepOneGmail(c: ConnectedGmailMailbox): Promise<void> {
  // orgId binds every later generation check to the credential org loaded below,
  // so a mid-sweep org merge (repoint, generation kept) aborts the sweep.
  const snapshot = { id: c.id, partnerId: c.partnerId, consentAttemptId: c.consentAttemptId, orgId: c.orgId };

  let saKey: string;
  try {
    // google_workspace_connections has forced org RLS; the sweep runs with no
    // ambient DB context, so load the credential inside an explicit system
    // context (as the connectionService helpers do) or the row is invisible and
    // a healthy mailbox would be wrongly marked reauth_required.
    const conn = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => loadGoogleConnection(c.orgId)),
    );
    if (!conn || conn.status !== 'active') {
      // Guard the org-merge race: the credential was loaded by the org captured at
      // enumeration (c.orgId). An org merge repoints this connection's org and
      // drops the loser's Google credential (keep-survivor), so a merge committing
      // between enumeration and now leaves c.orgId's credential legitimately gone
      // while the row is healthy under the survivor. Re-read the row's CURRENT org;
      // if it changed (or the row moved out of this generation), skip this sweep so
      // the next one loads the survivor credential — do NOT falsely mark a healthy
      // mailbox reauth_required. (setGmailMailboxStatus now also requires the
      // snapshot org, so it could not clobber the repointed row either; the early
      // return keeps this path explicit.)
      const currentOrgId = await getConnectedGmailMailboxOrgId(snapshot);
      if (currentOrgId !== c.orgId) return;
      await setGmailMailboxStatus(snapshot, 'reauth_required', 'google workspace connection missing or inactive');
      return;
    }
    saKey = decryptConnectionKey(conn);
  } catch (err) {
    // A missing/inactive credential is handled above (reauth_required). Reaching
    // here means the credential READ or decrypt threw — most often a transient DB
    // hiccup. Do NOT stamp a terminal 'error' (that status is excluded from the
    // next sweep, so a blip would permanently stop this mailbox until manual
    // intervention). Log and leave the mailbox 'connected' so the next sweep
    // retries; a persistent fault keeps surfacing here rather than going silent.
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[mailboxPoll] gmail credential load failed; will retry next sweep', { id: c.id });
    return;
  }

  // ONE session for this sweep: verify identity and do every read through it, so
  // the account check and the mail it reads are bound to the same token.
  const session = getInboundMailboxSession(saKey, c.mailboxAddress);

  // Verify the mailbox STILL resolves to the same Google account before ingesting
  // anything. An org merge repoints org_id (and thus which credential this sweep
  // loads), and an address can be reassigned to a different account. Comparing the
  // live sub to the stored one on every sweep is the safety gate that lets the merge
  // be a plain repoint (no forced reauth, so in-flight mail is not dropped): a
  // same-account merge keeps polling seamlessly, a different account is caught here.
  let liveSub: string;
  try {
    liveSub = (await session.identity()).sub;
  } catch (err) {
    const kind = classifyGmailError(err);
    if (kind === 'reauth') await setGmailMailboxStatus(snapshot, 'reauth_required', errMsg(err));
    else if (kind === 'fatal') await setGmailMailboxStatus(snapshot, 'error', errMsg(err));
    // rate_limit / transient: leave connected, retry next sweep.
    return;
  }
  if (liveSub !== c.googleAccountSub) {
    await setGmailMailboxStatus(snapshot, 'reauth_required', 'the Google account behind this mailbox changed; reconnect required');
    return;
  }

  // No cursor yet: establish the eligibility floor (connect time) and the
  // baseline history cursor, then process nothing this tick ("new mail from now").
  if (!c.historyId) {
    try {
      const startId = await getStartHistoryId(session.gmail);
      await seedGmailCursor(snapshot, startId, new Date());
    } catch (err) {
      const kind = classifyGmailError(err);
      if (kind === 'reauth') await setGmailMailboxStatus(snapshot, 'reauth_required', errMsg(err));
      else if (kind === 'fatal') await setGmailMailboxStatus(snapshot, 'error', errMsg(err));
      // rate_limit / transient: leave connected, retry next sweep.
    }
    return;
  }

  let changes: Awaited<ReturnType<typeof listInboxChanges>>;
  try {
    changes = await listInboxChanges(session.gmail, c.historyId);
  } catch (err) {
    if (err instanceof GmailHistoryExpiredError) {
      // Cursor too old to serve. Do NOT resume at "now" (that silently skips the
      // gap). Reconcile: enumerate INBOX since the eligibility floor and ingest
      // (durable dedup drops anything already ticketed), then commit a fresh
      // cursor. Mail that arrived AND left the inbox during the gap is not
      // recoverable and is not backfilled (documented, best-effort).
      await reconcileGmailAfterExpiry(c, snapshot, session.gmail);
      return;
    }
    const kind = classifyGmailError(err);
    if (kind === 'reauth') await setGmailMailboxStatus(snapshot, 'reauth_required', errMsg(err));
    else if (kind === 'fatal') await setGmailMailboxStatus(snapshot, 'error', errMsg(err));
    // rate_limit / transient: cursor NOT advanced, retried next tick.
    return;
  }

  const lastMessageAt = await ingestGmailIds(c, snapshot, session.gmail, changes.messageIds);
  if (lastMessageAt === ABORTED) return;

  // Advance the cursor ONLY after the page's messages are stored in Postgres, and
  // only if it is still at the value this sweep started from (compare-and-swap) so
  // an overlapping slow sweep cannot move it backward.
  if (changes.newHistoryId) {
    await updateHistoryCursor(snapshot, c.historyId, changes.newHistoryId, new Date(), lastMessageAt);
  }
}

/** Sentinel: the generation changed mid-ingest, so stop without advancing. */
const ABORTED = Symbol('aborted');

/** Fetch, normalize, and store a set of Gmail message ids under the connection's
 * generation. Rechecks the generation before every store. Returns the newest
 * message timestamp seen, or ABORTED if the generation went stale.
 *
 * No-loss policy: the cursor advances only after the whole page is stored in Postgres
 * (see the callers). We do NOT silently skip a message that fails to fetch — that
 * would advance the cursor past mail that was never recorded anywhere and lose it.
 * getFullMessage returns null for a 404 (deleted between listing and fetch — a real
 * race, correctly skipped); any other error propagates, aborting the page so the
 * cursor stays put and the next sweep retries. normalizeGmailMessage is total (it
 * never throws — malformed parts degrade to best-effort), so a weird message still
 * ingests rather than wedging the mailbox. A persistent non-404 fetch error is a
 * genuine Gmail anomaly on that message: it blocks that one mailbox (surfaced via
 * the sweep's captureException) rather than dropping a customer email — matching the
 * m365 path. A durable per-message dead-letter/replay ledger is the future
 * enhancement that would let such a message be set aside without blocking.
 *
 * The eligibility floor (the connection's `eligibleAfter`, the connect instant)
 * applies on BOTH paths: a message whose Gmail receipt time predates it is
 * pre-connection mail and is never ticketed. On the incremental path that is a
 * labelAdded(INBOX) change on an old message (e.g. an old thread moved back into
 * the inbox); on the recovery path the query is one second wide (see
 * listInboxMessageIdsSince). `minInternalDateMs` overrides the floor when given. */
async function ingestGmailIds(
  c: ConnectedGmailMailbox,
  snapshot: GmailMailboxSnapshot,
  gmail: gmail_v1.Gmail,
  ids: string[],
  minInternalDateMs?: number,
): Promise<Date | null | typeof ABORTED> {
  let lastMessageAt: Date | null = null;
  const floorMs = minInternalDateMs ?? c.eligibleAfter?.getTime() ?? null;
  if (!await isConnectedGmailMailboxCurrent(snapshot)) return ABORTED;
  for (const id of ids) {
    const msg = await getFullMessage(gmail, id);
    if (!msg) continue; // deleted between listing and fetch — a normal race
    // Pre-connection mail is never ticketed, whichever path surfaced it.
    if (floorMs != null && msg.internalDate != null
        && Number(msg.internalDate) < floorMs) continue;
    // Ingestion scope (decision A): ticket ONLY mail delivered to the support
    // mailbox per the MTA-stamped Delivered-To. history.list returns the whole INBOX
    // with no recipient filter, and the mailbox may be an alias on a personal/shared
    // account, so enqueueing everything would turn that account's unrelated mail into
    // tickets. A non-recipient message is deliberately left in the inbox (not an
    // error, not lost) and the cursor advances past it. Every skip is logged for
    // observability. Gmail's Delivered-To carries the exact delivered address — the
    // ALIAS for alias mail, the PRIMARY for direct mail (live-verified against
    // support-primary@example.com, 2026-09-22) — so alias mail is captured, not skipped.
    if (!isAddressedToMailbox(msg.payload?.headers ?? undefined, c.mailboxAddress)) {
      // Observability only. Do NOT log the message's recipient/correspondent headers
      // (Delivered-To / To / X-Original-To): when the support alias shares a mailbox
      // with someone's personal mail, those are third-party addresses that must not be
      // exported to centralized application logs. The connection id + Gmail message id
      // are enough to investigate a wrongly-filtered message (fetch it out-of-band).
      console.info('[mailboxPoll] gmail message skipped: not delivered to the support mailbox', {
        id: c.id,
        messageId: id,
      });
      continue;
    }
    const normalized = normalizeGmailMessage(msg, c.partnerId, c.mailboxAddress, c.googleAccountSub);
    // Revalidate the generation immediately before storing.
    if (!await isConnectedGmailMailboxCurrent(snapshot)) return ABORTED;
    await acceptInboundEmail(normalized, {
      provider: 'gmail',
      connectionId: c.id,
      partnerId: c.partnerId,
      tenantId: null,
      consentAttemptId: c.consentAttemptId,
    });
    // Track the NEWEST timestamp, not the last one enumerated: Gmail's
    // messages.list (recovery path) does not guarantee ascending internalDate
    // order, so a plain assignment could move last_message_at backward.
    if (msg.internalDate) {
      const ts = new Date(Number(msg.internalDate));
      if (!lastMessageAt || ts > lastMessageAt) lastMessageAt = ts;
    }
  }
  return lastMessageAt;
}

/** Recovery after an expired history cursor: capture a fresh baseline FIRST, then
 * enumerate INBOX since the eligibility floor and ingest, then commit the baseline.
 * Capturing the baseline before enumeration means any mail arriving during
 * enumeration is caught by the next incremental sweep (durable dedup absorbs the
 * small overlap). */
async function reconcileGmailAfterExpiry(
  c: ConnectedGmailMailbox,
  snapshot: GmailMailboxSnapshot,
  gmail: gmail_v1.Gmail,
): Promise<void> {
  // Without a durable floor we cannot bound recovery: searching "from now" would
  // permanently skip mail already in the inbox, and enumerating everything would
  // import the whole historical inbox as tickets. A seeded connection always has
  // a floor; if it is somehow absent, STOP without advancing (leave the cursor
  // expired) so the next sweep retries rather than losing mail.
  if (!c.eligibleAfter) {
    console.warn('[mailboxPoll] gmail history expired but no eligibility floor; skipping recovery', { id: c.id });
    return;
  }
  try {
    const baseline = await getStartHistoryId(gmail);
    const floorSec = Math.floor(c.eligibleAfter.getTime() / 1000);
    const floorMs = c.eligibleAfter.getTime();
    // STREAM the enumeration one page at a time so an expired mailbox with a very
    // large post-floor backlog never accumulates the whole inbox in memory. Each
    // page is ingested and released; the cursor is advanced ONCE after all pages
    // (interruption leaves the expired cursor untouched, so the next sweep replays
    // safely — dedup prevents duplicate tickets).
    let lastMessageAt: Date | null = null;
    let enumerated = 0;
    let aborted = false;
    await forEachInboxPageSince(gmail, floorSec, async (pageIds) => {
      enumerated += pageIds.length;
      // Pass the exact-millisecond floor: the query is widened by 1s so the floor
      // second is never missed, so ingest must drop anything genuinely before the
      // floor (pre-connection mail).
      // Gmail lists the newest first; take a page from its end, so that a first mail
      // is stored before the reply to it.
      const r = await ingestGmailIds(c, snapshot, gmail, [...pageIds].reverse(), floorMs);
      if (r === ABORTED) { aborted = true; return false; }
      if (r && (!lastMessageAt || r > lastMessageAt)) lastMessageAt = r;
      return true;
    });
    if (aborted) return;
    // CAS against the expired cursor we started from: if a concurrent sweep already
    // recovered and advanced the cursor, this commit matches 0 rows rather than
    // clobbering the newer baseline. c.historyId is non-null here (an expired
    // cursor is what raised GmailHistoryExpiredError to reach this path).
    await updateHistoryCursor(snapshot, c.historyId!, baseline, new Date(), lastMessageAt);
    console.warn('[mailboxPoll] gmail history expired; reconciled', { id: c.id, enumerated });
  } catch (err) {
    const kind = classifyGmailError(err);
    if (kind === 'reauth') await setGmailMailboxStatus(snapshot, 'reauth_required', errMsg(err));
    else if (kind === 'fatal') await setGmailMailboxStatus(snapshot, 'error', errMsg(err));
    // rate_limit / transient: cursor left expired; next sweep retries reconciliation.
  }
}

// The app password is sealed with the column AAD bound to the connection id
// (imapConnection.connectImapMailbox seals it), so the sweep re-derives the
// same AAD to open it.
const imapPasswordSpec = encryptedColumnRegistry.find(
  (entry) => entry.table === 'ticket_mailbox_connections' && entry.column === 'imap_password_encrypted',
);
if (!imapPasswordSpec) {
  throw new Error('IMAP mailbox password is missing from the encrypted column registry');
}

/** Messages one IMAP mailbox ingests per sweep. The cursor advances only past
 * the messages actually fetched, so a capped sweep leaves the rest for the
 * next tick. */
const IMAP_SWEEP_MESSAGE_LIMIT = 50;

/**
 * Process one connected IMAP mailbox (#10952 phase 2). Read-only IMAP
 * (fetchAll with no bodyPart flags): nothing is marked read, and the cursor is
 * the folder's UIDVALIDITY plus the highest imported UID. The first sweep
 * seeds the cursor below the folder's current highest UID and imports nothing;
 * later sweeps fetch the UIDs above the cursor, re-check the generation before
 * every store, and advance the cursor only after the batch is stored
 * (compare-and-swap). A UIDVALIDITY the server reports that differs from the
 * stored one means the folder's UIDs were recycled: the row pauses at
 * 'rebaseline_required' until an operator re-baselines it from the settings
 * card.
 */
async function sweepOneImap(c: ConnectedImapMailbox): Promise<void> {
  const snapshot: ImapMailboxSnapshot = { id: c.id, partnerId: c.partnerId, consentAttemptId: c.consentAttemptId };

  if (!await isConnectedImapMailboxCurrent(snapshot)) return;

  // Open the app password with the column's AAD. A decrypt fault is a key or
  // config problem, not an IMAP one: report and leave the mailbox connected so
  // the next sweep retries (same posture as the Gmail credential load).
  let password: string | null;
  try {
    password = decryptSecret(c.imapPasswordEncrypted, { aad: columnAad(imapPasswordSpec!, c.id) });
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[mailboxPoll] imap password decrypt failed; will retry next sweep', { id: c.id });
    return;
  }
  if (!password) {
    console.error('[mailboxPoll] imap password could not be read; will retry next sweep', { id: c.id });
    return;
  }

  // Host allowlist: the operator may have dropped the host from
  // TICKET_MAILBOX_IMAP_ALLOWED_HOSTS. A config fault, not mailbox health —
  // report and retry next sweep rather than stamp a terminal status.
  let destination: ReturnType<typeof getImapDestination>;
  try {
    destination = getImapDestination(c.imapHost);
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[mailboxPoll] imap host no longer allowed; will retry next sweep', { id: c.id, host: c.imapHost });
    return;
  }

  const seeded = c.imapUidValidity === null || c.imapLastUid === null;
  let result: ImapPollResult;
  try {
    result = await pollImapMailbox(destination, {
      username: c.imapUsername,
      password,
      folder: c.imapFolder,
      afterUid: seeded ? 0 : c.imapLastUid!,
      // A seed sweep reads folder metadata only: the poll client fetches no
      // messages for an empty UID set.
      limit: seeded ? 0 : IMAP_SWEEP_MESSAGE_LIMIT,
    });
  } catch (err) {
    if (err instanceof ImapPollError) {
      if (err.kind === 'auth') {
        await setImapMailboxStatus(snapshot, 'reauth_required', errMsg(err));
      } else {
        // Transient: cursor not advanced, the mailbox stays connected, and the
        // failure counts on its health.
        await recordImapTransientPollFailure(snapshot, new Date());
      }
      return;
    }
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[mailboxPoll] sweepOneImap poll crashed', { id: c.id });
    return;
  }

  // UIDs recycled under the stored cursor: nothing above the old cursor can be
  // trusted. Pause for an operator re-baseline (the settings card offers the
  // one action).
  if (!seeded && result.uidValidity !== c.imapUidValidity) {
    await setImapMailboxStatus(
      snapshot,
      'rebaseline_required',
      `folder UIDVALIDITY changed from ${c.imapUidValidity} to ${result.uidValidity}; the folder's UIDs were recycled`,
    );
    return;
  }

  if (seeded) {
    // Park the cursor below the folder's current highest UID: mail already in
    // the folder is pre-connection (the eligibility floor would drop it
    // anyway); only mail arriving from now on is imported. A losing race on a
    // never-seeded row returns false and goes incremental on the next read.
    await seedImapCursor(snapshot, result.uidValidity, Math.max(result.uidNext - 1, 0));
    return;
  }

  const expectedUidValidity = c.imapUidValidity!;
  const expectedLastUid = c.imapLastUid!;
  let lastMessageAt: Date | null = null;
  let newLastUid = expectedLastUid;
  for (const msg of result.messages) {
    // Over the cap: refused BEFORE parsing (the normalizer buffers the whole
    // source in memory). The skip is a decision, so the cursor moves past it.
    if (msg.source.length > MAX_IMAP_MESSAGE_BYTES) {
      console.info('[mailboxPoll] imap message skipped: over the size cap', { id: c.id, uid: msg.uid });
      newLastUid = msg.uid;
      continue;
    }
    // Pre-connection mail is never ticketed (the eligibility floor, exact-ms).
    // A missing INTERNALDATE passes the floor, like the Gmail path.
    const floorMs = c.eligibleAfter?.getTime() ?? null;
    if (floorMs != null && msg.internalDate != null && msg.internalDate.getTime() < floorMs) {
      newLastUid = msg.uid;
      continue;
    }
    // Delivered-To gate (same rule as Gmail): a message addressed elsewhere is
    // left in the folder and the cursor advances past it. A self-hosted MTA may
    // stamp no Delivered-To at all, and then the message is accepted.
    // Parsing degrades instead of throwing (the normalizeGmailMessage posture):
    // a source mailparser cannot read cannot pass the gate either, so it is
    // skipped with the exception captured, and the cursor moves past it — a
    // poison message must not wedge the whole mailbox. A STORE fault still
    // propagates below: the cursor never advances past mail that was not
    // recorded (the no-loss policy the Gmail path follows).
    let normalized: NormalizedInboundEmail;
    try {
      const parsed = await parseImapMessageSource(msg.source);
      if (!isAddressedToImapMailbox(parsed.headerLines, c.mailboxAddress)) {
        console.info('[mailboxPoll] imap message skipped: not delivered to the support mailbox', { id: c.id, uid: msg.uid });
        newLastUid = msg.uid;
        continue;
      }
      normalized = await normalizeImapMessage(msg, c.partnerId, c.mailboxAddress, c.id, expectedUidValidity);
    } catch (err) {
      captureException(err instanceof Error ? err : new Error(String(err)));
      console.error('[mailboxPoll] imap message skipped: source could not be parsed', { id: c.id, uid: msg.uid });
      newLastUid = msg.uid;
      continue;
    }
    // Revalidate the generation immediately before storing.
    if (!await isConnectedImapMailboxCurrent(snapshot)) return;
    await acceptInboundEmail(normalized, {
      provider: 'imap',
      connectionId: c.id,
      partnerId: c.partnerId,
      tenantId: null,
      consentAttemptId: c.consentAttemptId,
    });
    newLastUid = msg.uid;
    if (msg.internalDate && (!lastMessageAt || msg.internalDate > lastMessageAt)) lastMessageAt = msg.internalDate;
  }

  // Advance the cursor ONLY after the batch is stored, and only if it is still
  // at the UIDVALIDITY/UID this sweep started from (compare-and-swap).
  await updateImapCursor(snapshot, expectedUidValidity, expectedLastUid, newLastUid, new Date(), lastMessageAt);
}

export async function runMailboxSweep(): Promise<void> {
  // Oldest attempt first (listConnectedMailboxes orders by last_poll_attempt_at),
  // under one deadline for the whole Microsoft 365 pass (#8308).
  const connections = await listConnectedMailboxes();
  const passDeadlineAt = Date.now() + GRAPH_POLL_PASS_BUDGET_MS;
  const leaveRest = (i: number) => {
    console.warn('[mailboxPoll] pass deadline reached; mailboxes left for the next sweep', {
      left: connections.length - i,
      total: connections.length,
      ids: connections.slice(i).map((m) => m.id),
      limit: 'pass_deadline',
    });
  };
  for (const [i, c] of connections.entries()) {
    if (passDeadlineAt - Date.now() < GRAPH_POLL_MIN_MAILBOX_START_MS) {
      // Not stamped, so these go ahead of every mailbox this pass reached.
      leaveRest(i);
      break;
    }
    try {
      // Stamped before any token or Graph work, so a mailbox that hangs or fails
      // still moves behind the ones not reached. A mailbox whose stamp fails is
      // not polled this sweep: polling it without moving it would let it stay
      // ahead of the mailboxes behind it on every sweep and starve them. One that
      // stamps no row is claimed by an overlapping sweep, or changed generation
      // since the listing; either way it must not spend this pass.
      let stamped: boolean;
      try {
        stamped = await recordPollAttempt(c, GRAPH_POLL_ATTEMPT_CLAIM_MS);
      } catch (err) {
        // Skipped this sweep. Count a transient failure (best effort: it writes
        // the same row) and report it, so a stamp that keeps failing shows on
        // the mailbox's health instead of leaving it unpolled and reading healthy.
        captureException(err instanceof Error ? err : new Error(String(err)));
        await recordTransientPollFailure(c, new Date()).catch((countErr: unknown) => {
          captureException(countErr instanceof Error ? countErr : new Error(String(countErr)));
        });
        console.error('[mailboxPoll] could not record the poll attempt; skipping this mailbox this sweep', {
          id: c.id,
          err: errMsg(err),
        });
        continue;
      }
      if (!stamped) continue;
      // The stamp is a database write and can be slow; check again so a mailbox
      // never starts its token and Graph work without its minimum share. This one
      // was stamped but not started, so clear the stamp: it then goes first next
      // sweep with the mailboxes this pass did not reach.
      if (passDeadlineAt - Date.now() < GRAPH_POLL_MIN_MAILBOX_START_MS) {
        await releaseOrCount(c);
        leaveRest(i);
        break;
      }
      await sweepOne(c, passDeadlineAt);
    } catch (err) {
      captureException(err instanceof Error ? err : new Error(String(err)));
      console.error('[mailboxPoll] sweepOne crashed', { id: c.id });
    }
  }

  const gmailConnections = await listConnectedGmailMailboxes();
  // Bounded concurrency: sweeps are independent per mailbox, so a single slow (or
  // timing-out) Google request no longer serially starves every later mailbox — at
  // most GMAIL_SWEEP_CONCURRENCY are in flight and one stuck lane blocks only itself.
  // Kept small so concurrent per-sweep DB contexts stay well under the connection pool.
  await runWithConcurrency(gmailConnections, GMAIL_SWEEP_CONCURRENCY, async (c) => {
    try {
      await sweepOneGmail(c);
    } catch (err) {
      captureException(err instanceof Error ? err : new Error(String(err)));
      console.error('[mailboxPoll] sweepOneGmail crashed', { id: c.id });
    }
  });

  const imapConnections = await listConnectedImapMailboxes();
  // Sequential, unlike the Gmail lanes: the poll client owns one TLS connection
  // and its own deadline per mailbox, and a partner's IMAP mailboxes usually
  // live on the same server — concurrency would buy little and cost socket and
  // pool pressure.
  await runWithConcurrency(imapConnections, 1, async (c) => {
    try {
      await sweepOneImap(c);
    } catch (err) {
      captureException(err instanceof Error ? err : new Error(String(err)));
      console.error('[mailboxPoll] sweepOneImap crashed', { id: c.id });
    }
  });
}

/**
 * One tick of this job. Mail that is stored and not finished comes first: it needs
 * no mailbox, so it does not wait for this tick's poll. A fault in one part does not
 * stop the other.
 */
export async function runMailboxTick(): Promise<void> {
  await runInboundIntakePass().catch((err: unknown) => {
    captureException(err instanceof Error ? err : new Error(String(err)));
  });
  await runMailboxSweep();
}

const GMAIL_SWEEP_CONCURRENCY = 4;

/** Run `fn` over `items` with at most `limit` in flight at once. Each task is
 * self-contained (fn swallows its own errors), so one lane never blocks another. */
async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!);
    }
  });
  await Promise.all(workers);
}

let queue: Queue<SweepJobData> | null = null;
let worker: Worker<SweepJobData> | null = null;

export async function initializeTicketMailboxPollWorker(): Promise<void> {
  if (worker) return;

  queue = new Queue<SweepJobData>(QUEUE_NAME, { connection: getBullMQConnection() });
  await queue.add(
    'sweep',
    { type: 'sweep' },
    {
      jobId: SWEEP_JOB_ID,
      repeat: { every: SWEEP_INTERVAL_MS },
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 100 },
    },
  );

  worker = new Worker<SweepJobData>(
    QUEUE_NAME,
    async (_job: Job<SweepJobData>) => {
      await runMailboxTick();
    },
    { connection: getBullMQConnection(), concurrency: 1 },
  );
  attachWorkerObservability(worker, 'ticketMailboxPollWorker');

  worker.on('failed', (job, err) => {
    console.error('[mailboxPoll] sweep job failed', { id: job?.id, err: err?.message });
  });
  console.log('[mailboxPoll] worker initialized');
}

export async function shutdownTicketMailboxPollWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (queue) {
    await queue.close();
    queue = null;
  }
}
