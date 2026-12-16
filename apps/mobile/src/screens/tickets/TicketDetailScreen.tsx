import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Alert,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { NavigationProp, RouteProp } from '@react-navigation/native';
import { useFocusEffect, useNavigation, useRoute } from '@react-navigation/native';

import { palette, radii, spacing, type } from '../../theme';
import { useAppDispatch, useAppSelector } from '../../store';
import { applyStatusChange, markRepliesRead, syncTicketFromDetail } from '../../store/ticketsSlice';
import {
  needsAttentionChanged,
  pendingWritesChanged,
  runningTimerAdopted,
  stoppedTimer,
  timeAccessDenied,
} from '../../store/timeSlice';
import { startTimer, stopTimer } from '../../services/timeEntries';
import {
  enqueue,
  parkNeedsAttention,
  readNeedsAttention,
  readQueue,
} from '../../services/timeEntryQueue';
import {
  clearLocalTimer,
  readLocalTimer,
  stampNow,
  writeLocalTimer,
} from '../../services/localTimer';
import { useNetworkConnected } from '../../lib/useNetworkConnected';
import {
  fetchWorkTypes,
  shouldReportWorkTypeLoadFailure,
  type WorkType,
} from '../../services/workTypes';
import { WorkTypePicker } from '../../components/WorkTypePicker';
import { shouldShowWorkTypePicker } from '../../components/workTypePickerOptions';
import {
  addTicketComment,
  allowedQuickStatuses,
  changeTicketStatus,
  getTicket,
  markTicketRepliesRead,
  statusRequiresResolutionNote,
  SYSTEM_COMMENT_TYPES,
  type TicketDetail,
  type TicketStatus,
} from '../../services/tickets';
import {
  openAttachmentExternally,
  pickDocument,
  pickFromCamera,
  pickFromLibrary,
  prepareImage,
  toAttachmentError,
  uploadTicketAttachment,
  type PickOutcome,
  type TicketAttachmentMeta,
} from '../../services/ticketAttachments';
import type { TicketsStackParamList } from '../../navigation/MainNavigator';
import { navigateToTicket } from '../../navigation/navigationRef';
import { AttachmentChip } from '../../components/AttachmentChip';
import { useToast } from '../../components/toast/ToastHost';
import { relativeTime } from '../../lib/relativeTime';
import { reportInternalError, safeReportInternalError } from '../../lib/errorReporting';

import {
  isVisibleActivityEntry,
  priorityColor,
  priorityLabel,
  statusLabel,
  requesterLabel,
  ticketRef,
  visibleActivityCount,
} from './ticketCopy';
import {
  autoReplyMode,
  buildCommentSubmission,
  COMMENT_MODES,
  composerPlaceholder,
  initialCommentMode,
  internalBannerText,
  isPublicForMode,
  modeTabLabel,
  submitLabel,
  type CommentMode,
} from './commentMode';
import { APPROVAL_REQUIRED_PROMPT, startForTicket, stopRunningTimer } from './timerActions';
import { SitePinButton } from '../time/SitePinButton';
import {
  startOutcomeEffects,
  stopComposerTicketId,
  stopOutcomeEffects,
} from './timerOutcomeEffects';
import { commentMeta, openingLine } from './assistThreadCopy';
import { useTicketLive } from './useTicketLive';
import { AssistLiveBar } from './components/AssistLiveBar';
import { CommentAttachments } from './CommentAttachments';
import {
  addPickedFiles,
  attachDisabledReason,
  canSend,
  claimableIds,
  markFailed,
  markUploaded,
  markUploading,
  remainingSlots,
  removeChip,
  sendButtonLabel,
  type AttachmentChip as Chip,
} from './attachmentComposer';

type DetailRoute = RouteProp<TicketsStackParamList, 'TicketDetail'>;

/**
 * Candidate quick actions for the phone — deliberately not the full status set.
 * Filtered per ticket through `allowedQuickStatuses`, because the API 409s on
 * an illegal transition (a closed ticket can only reopen to `open`, and a
 * resolved one cannot go back to `pending`).
 */
const QUICK_STATUS_CANDIDATES: readonly TicketStatus[] = ['open', 'pending', 'resolved'];

/**
 * The three attach sources, rendered as a visible row rather than hidden behind
 * an action sheet.
 *
 * The plan called for an action sheet; a row is what actually works on both
 * platforms without a new dependency. `ActionSheetIOS` is iOS-only, and
 * `Alert.alert` — the cross-platform stand-in — silently degrades past three
 * buttons on Android, which is exactly the count this needs plus Cancel. The
 * row also costs one tap instead of two.
 */
const ATTACH_ACTIONS: readonly {
  key: string;
  label: string;
  pick: (remaining: number) => Promise<PickOutcome>;
}[] = [
  { key: 'camera', label: 'Camera', pick: () => pickFromCamera() },
  { key: 'library', label: 'Library', pick: (remaining) => pickFromLibrary(remaining) },
  { key: 'file', label: 'File', pick: () => pickDocument() },
];

/**
 * What a permission-denied alert should call the capability — distinct from
 * the button `label` above ("Library" reads fine as a tap target but is vague
 * as "Library access is off for Breeze"; #5103 also flagged the generic
 * "that" this used to say instead of naming anything at all).
 */
const PERMISSION_CAPABILITY_NAME: Record<string, string> = {
  camera: 'Camera',
  library: 'Photo Library',
};

export function TicketDetailScreen() {
  const route = useRoute<DetailRoute>();
  // Navigation can reuse the route. Keep drafts, measurements and sessions scoped to one ticket.
  return <TicketDetail key={route.params.ticketId} route={route} />;
}

function TicketDetail({ route }: { route: DetailRoute }) {
  const navigation = useNavigation<NavigationProp<TicketsStackParamList>>();
  const { ticketId } = route.params;
  const dispatch = useAppDispatch();

  const [ticket, setTicket] = useState<TicketDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  /**
   * Not reset after a successful send — mirroring the web composer, which also
   * leaves `mode` alone and only clears the text and chips. A reply is rarely a
   * single message, and silently snapping the composer back to a different
   * visibility between two sends is its own surprise. The mode stays legible
   * the whole time (selected tab, wash, button label), and the screen unmounts
   * on navigate-away, so the seed below reasserts itself every time a ticket is
   * opened fresh.
   *
   * The seed is the route's `composeMode` when it names one (#5366 — stopping a
   * timer opens the ticket in `internal`), otherwise `DEFAULT_COMMENT_MODE`.
   * `initialCommentMode` owns that choice so it is assertable: this file is a
   * `.tsx` the node-only Vitest config never imports.
   */
  const [commentMode, setCommentMode] = useState<CommentMode>(() =>
    initialCommentMode(route.params)
  );
  const [resolutionNote, setResolutionNote] = useState('');
  const [pendingStatus, setPendingStatus] = useState<TicketStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const { show: showToast } = useToast();
  const [timerNotice, setTimerNotice] = useState<string | null>(null);
  const [timerBusy, setTimerBusy] = useState(false);
  // #4628 W04. `undefined` = Default: the start omits workTypeId and the server
  // applies the ticket category's default work type (§3.1).
  const [workTypes, setWorkTypes] = useState<WorkType[]>([]);
  const [workTypeId, setWorkTypeId] = useState<string | undefined>(undefined);
  const [chips, setChips] = useState<Chip[]>([]);
  /**
   * Mirror of `chips` readable synchronously.
   *
   * Same reason as `inFlight` below: `chips` is render-captured, so two picks
   * dispatched before React commits would both compute their free slots from
   * the same stale array and overrun the five-per-comment cap. Every write goes
   * through `applyChips`, which keeps the two in step.
   */
  const chipsRef = useRef<Chip[]>([]);
  const applyChips = useCallback((next: (prev: Chip[]) => Chip[]): Chip[] => {
    const value = next(chipsRef.current);
    chipsRef.current = value;
    setChips(value);
    return value;
  }, []);

  const connected = useNetworkConnected();
  const running = useAppSelector((state) => state.time.running);
  // Sticky for the session: once the server has refused this account the
  // control is withdrawn rather than re-offered and failing (see timeSlice).
  const timeDenial = useAppSelector((state) => state.time.denial);
  const timerInFlight = useRef(false);

  // `busy` is render-captured, so two taps before React commits can both see
  // false and fire duplicate requests. This ref is the synchronous lock.
  const inFlight = useRef(false);
  // Only the newest load() may publish; an earlier GET finishing later must not
  // replace a fresher ticket. Also gates writes after unmount.
  const loadGeneration = useRef(0);
  const fullLoadPending = useRef(false);
  const refreshing = useRef<Promise<void> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /**
   * #5366. The composer sits at the END of the scroll content, so "open the
   * ticket ready to write" is two moves: scroll the list to the bottom, then
   * raise the keyboard. Both need imperative handles.
   */
  const composerRef = useRef<TextInput>(null);
  const scrollRef = useRef<ScrollView>(null);
  const focusFrame = useRef<number | null>(null);
  const focusComposer = useCallback(() => {
    // Deferred a frame: callers run from an effect or a stop handler, and the
    // ScrollView's content height is only known after the native layout pass
    // that follows this commit — scrolling in the same tick lands short of the
    // composer on a long activity feed. The keyboard is raised AFTER the
    // scroll so `automaticallyAdjustKeyboardInsets` (iOS) applies its inset to
    // a list already at the bottom, which is what keeps the composer clear of
    // the keyboard instead of under it.
    if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current);
    focusFrame.current = requestAnimationFrame(() => {
      focusFrame.current = null;
      if (!mounted.current) return;
      scrollRef.current?.scrollToEnd({ animated: true });
      composerRef.current?.focus();
    });
  }, []);
  useEffect(
    () => () => {
      if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current);
    },
    []
  );

  /**
   * Returns true when the ticket was refreshed. Callers that just mutated
   * something use the result to decide whether they can honestly report
   * success: a POST that succeeded followed by a GET that failed leaves the
   * screen showing stale data, and silently toasting "done" hides that.
   */
  const load = useCallback(async (): Promise<boolean> => {
    const generation = ++loadGeneration.current;
    fullLoadPending.current = true;
    const isCurrent = () => mounted.current && loadGeneration.current === generation;
    setLoading(true);
    setLoadError(null);
    try {
      const fetched = await getTicket(ticketId);
      // A superseded or unmounted load reports failure rather than writing:
      // callers use the boolean to decide whether they may claim success, and
      // this one's data is no longer the freshest.
      if (!isCurrent()) return false;
      setTicket(fetched);
      // Keep the queue in step with what this screen now displays, so Redux and
      // the detail view cannot hold two different authoritative statuses. This
      // is the PASSIVE path: update in place, never drop the row.
      dispatch(
        syncTicketFromDetail({
          id: ticketId,
          status: fetched.status,
          statusName: fetched.statusName,
          statusColor: fetched.statusColor,
        })
      );
      return true;
    } catch (err: unknown) {
      if (!isCurrent()) return false;
      const apiError = err as { message?: string };
      setLoadError(apiError.message || 'Could not load this ticket.');
      return false;
    } finally {
      if (isCurrent()) {
        fullLoadPending.current = false;
        setLoading(false);
      }
    }
  }, [ticketId, dispatch]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshThread = useCallback(() => {
    // Ticks skip overlapping work. A push can wait for the same request before scrolling.
    if (refreshing.current || fullLoadPending.current) return refreshing.current;
    const generation = loadGeneration.current;
    refreshing.current = getTicket(ticketId)
      .then(next => {
        if (mounted.current && generation === loadGeneration.current) setTicket(next);
      })
      .catch(() => {
        // A missed tick is silent. The next tick retries.
      })
      .finally(() => { refreshing.current = null; });
    return refreshing.current;
  }, [ticketId]);

  const live = useTicketLive(ticket, refreshThread);
  const join = live?.actions.join;
  useEffect(() => {
    if (route.params.joinLive !== true || !join) return;
    void join();
    navigation.setParams({ joinLive: false });
  }, [route.params.joinLive, join, navigation]);

  // Read the latest draft only at the transition. Typing or clearing it is not a new intent.
  const requestReply = useEffectEvent(() => {
    setCommentMode(current => autoReplyMode(current, comment));
  });
  const liveState = live?.state;
  useEffect(() => {
    if (liveState?.kind === 'live') requestReply();
  }, [liveState]);

  const loaded = ticket !== null;
  const lastCommentId = ticket?.comments.at(-1)?.id;
  useFocusEffect(useCallback(() => {
    if (!loaded) return;
    const markRead = () => {
      void markTicketRepliesRead(ticketId)
        .then(() => dispatch(markRepliesRead(ticketId)))
        .catch(error => {
          const status = typeof error?.statusCode === 'number' ? error.statusCode : error?.name ?? 'Error';
          console.warn('Could not mark ticket replies read', ticketId, status);
        });
    };
    if (AppState.currentState === 'active') markRead();
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'active') markRead();
    });
    return () => subscription.remove();
  }, [dispatch, loaded, lastCommentId, ticketId]));

  /**
   * #5366. Honour `focusComposer` once per navigation.
   *
   * Waits for `ticket`: until the load resolves this screen renders a spinner
   * and the composer is not mounted at all, so a focus here would land on a
   * null ref and be silently lost — the failure this feature exists to remove.
   *
   * `setParams({ focusComposer: false })` is what makes it once-per-navigation
   * rather than once-per-render: every later re-render (a reload, a chip, a
   * keystroke) re-runs this effect, and without clearing the flag it would drag
   * the list back to the bottom under the technician mid-scroll. Clearing it
   * also leaves a *later* navigate to this same already-mounted route free to
   * flip false -> true and focus again, which a one-shot ref would swallow.
   */
  const focusComposerParam = route.params.focusComposer;
  const composeModeParam = route.params.composeMode;
  useEffect(() => {
    if (focusComposerParam !== true || ticket === null) return;
    navigation.setParams({ focusComposer: false });
    // Re-seed the mode too: on a navigate to a ticket that is ALREADY mounted
    // react-navigation updates params in place, and the useState seed above
    // only ever runs on mount.
    if (composeModeParam === 'reply') requestReply();
    else setCommentMode(initialCommentMode({ composeMode: composeModeParam }));
    focusComposer();
  }, [focusComposerParam, composeModeParam, ticket, navigation, focusComposer]);

  const { commentId } = route.params;
  const replyTap = composeModeParam === 'reply' && !focusComposerParam;
  const commentPositions = useRef(new Map<string, number>());
  const [scrollTarget, setScrollTarget] = useState<{ id: string; y?: number }>();
  const prepareScroll = useEffectEvent(async (id?: string) => {
    // On an already open ticket the notification may be newer than the thread.
    if (ticket && !ticket.comments.some(c => c.id === id)) await refreshThread();
  });

  useEffect(() => {
    if (!commentId && !replyTap) return;
    if (replyTap) requestReply();
    let cancelled = false;
    void prepareScroll(commentId).then(() => {
      if (cancelled) return;
      if (commentId) setScrollTarget({ id: commentId, y: commentPositions.current.get(commentId) });
      else navigation.setParams({ composeMode: undefined, commentId: undefined });
    });
    return () => { cancelled = true; };
  }, [commentId, replyTap, navigation]);

  function recordPosition(id: string, y: number) {
    commentPositions.current.set(id, y);
    if (id === commentId) setScrollTarget(target => target?.id === id ? { id, y } : target);
  }

  useEffect(() => {
    if (loading || !ticket || !scrollTarget || scrollTarget.id !== commentId) return;
    const found = ticket.comments.some(c => c.id === commentId && isVisibleActivityEntry(c));
    if (found && scrollTarget.y === undefined) return; // Wait for the row's onLayout.
    const frame = requestAnimationFrame(() => {
      if (found) scrollRef.current?.scrollTo({ y: scrollTarget.y, animated: true });
      else scrollRef.current?.scrollToEnd({ animated: true });
      setScrollTarget(undefined);
      navigation.setParams(replyTap
        ? { composeMode: undefined, commentId: undefined }
        : { commentId: undefined });
    });
    return () => cancelAnimationFrame(frame);
  }, [loading, ticket, scrollTarget, commentId, navigation, replyTap]);

  /**
   * Prepare and upload ONE chip's file.
   *
   * `prepareImage` runs here rather than at pick time so a Retry re-derives
   * from the ORIGINAL local file: a resized temp file can be purged from the
   * cache between the failure and the retry, and re-manipulating is cheap
   * next to losing the photo.
   */
  const uploadChip = useCallback(
    async (chip: Chip) => {
      try {
        const prepared = await prepareImage(chip.file);
        const meta = await uploadTicketAttachment(ticketId, prepared);
        if (mounted.current) applyChips((prev) => markUploaded(prev, chip.localId, meta.id));
      } catch (err: unknown) {
        reportInternalError(err, 'ticket-attachment-upload');
        const failure = toAttachmentError(err);
        if (mounted.current) {
          applyChips((prev) => markFailed(prev, chip.localId, failure.message, failure.retryable));
        }
      }
    },
    [ticketId, applyChips]
  );

  const handlePick = useCallback(
    async (pick: () => Promise<PickOutcome>, capability: string) => {
      // Total by contract — `runPicker` converts a native throw into a
      // `failed` outcome, so this never rejects into the `void` at the tap site.
      const outcome = await pick();
      if (!outcome.ok) {
        if (!mounted.current) return;
        // A cancel is the user's own choice and gets no toast; the other two
        // are failures they cannot otherwise see.
        if (outcome.reason === 'permission-denied') {
          // A toast auto-hides in under 2s with no way back — useless for a
          // denial the technician can only fix in Settings. An alert names
          // the capability (not "that", #5103) and offers a real next step
          // instead of leaving them to find Settings on their own.
          Alert.alert(
            `${capability} access is off for Breeze`,
            'Turn it on in Settings to continue.',
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Open Settings',
                onPress: () => {
                  // openSettings() rejects on a device with no reachable
                  // Settings intent (locked-down MDM, an odd OS build) — the
                  // one actionable button in this dialog going silently dead
                  // is exactly the "nothing happens" failure this alert
                  // exists to fix, one level down.
                  Linking.openSettings().catch((err: unknown) => {
                    reportInternalError(err, 'ticket-attachment-open-settings');
                    if (mounted.current) {
                      showToast({ kind: 'error', text: "Couldn't open Settings. Open it manually." });
                    }
                  });
                },
              },
            ]
          );
        } else if (outcome.reason === 'failed') {
          showToast({ kind: 'error', text: outcome.message });
        }
        return;
      }
      if (!mounted.current) return;

      const before = chipsRef.current.length;
      const added = addPickedFiles(chipsRef.current, outcome.files);
      applyChips(() => added.chips);
      const started = added.chips.slice(before);

      if (added.rejected > 0) {
        showToast({
          kind: 'error',
          text: `Only 5 files per comment — ${added.rejected} not added.`,
        });
      }
      // Sequential, not Promise.all: the server rate-limits uploads at 30/min
      // per user and a phone's uplink is the bottleneck anyway.
      for (const chip of started) await uploadChip(chip);
    },
    [uploadChip, applyChips]
  );

  const retryChip = useCallback(
    (localId: string) => {
      const target = chipsRef.current.find((c) => c.localId === localId);
      if (!target) return;
      applyChips((prev) => markUploading(prev, localId));
      void uploadChip(target);
    },
    [uploadChip, applyChips]
  );

  const openAttachment = useCallback(
    async (attachment: TicketAttachmentMeta) => {
      try {
        await openAttachmentExternally(
          ticketId,
          attachment.id,
          attachment.originalFilename,
          attachment.contentType
        );
      } catch (err: unknown) {
        reportInternalError(err, 'ticket-attachment-open');
        const failure = toAttachmentError(err);
        if (mounted.current) showToast({ kind: 'error', text: failure.message });
      }
    },
    [ticketId]
  );

  const submitComment = useCallback(async () => {
    // `isPublic` is derived, never a literal: a hardcoded `true` here is what
    // made every comment from a phone email the requester, and a hardcoded
    // boolean is invisible to a test. `buildCommentSubmission` is the one
    // place the mode becomes a visibility flag, and it is covered by
    // commentMode.test.ts.
    const submission = buildCommentSubmission({
      mode: commentMode,
      text: comment,
      attachmentIds: claimableIds(chips),
    });
    // Not `!content`: the API accepts a comment carrying only attachments
    // (`addTicketCommentSchema` refines "text OR at least one attachment"), so
    // gating on text alone would block a photo-only reply.
    if ((!submission.content && submission.attachmentIds.length === 0) || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const created = await addTicketComment(
        ticketId,
        submission.content,
        submission.isPublic,
        submission.attachmentIds
      );
      setComment('');
      // Only clear once the claim succeeded — a failed POST leaves the pending
      // rows claimable, and dropping the chips would strand them until the
      // server's 24h reaper runs.
      applyChips(() => []);
      const refreshed = await load();
      if (!refreshed) {
        // The POST succeeded but the re-read did not. Append the comment the
        // server returned so the user sees their own text, and say plainly
        // that the rest of the view may be stale.
        setTicket((prev) => (prev ? { ...prev, comments: [...prev.comments, created] } : prev));
        showToast({ kind: 'error', text: 'Comment added, but the ticket could not be refreshed.' });
      } else {
        showToast({ kind: 'success', text: 'Comment added' });
      }
    } catch (err: unknown) {
      reportInternalError(err, 'ticket-comment');
      if (mounted.current) {
        // A failed claim (ATTACHMENT_NOT_CLAIMABLE) has its own copy; anything
        // else falls back to the server's message. The chips are deliberately
        // NOT cleared here — the pending rows are still claimable, so a retry
        // can still post them.
        const code = (err as { code?: unknown } | null)?.code;
        const text = code === 'ATTACHMENT_NOT_CLAIMABLE'
          ? toAttachmentError(err).message
          : (err as { message?: string }).message || 'Could not add comment.';
        showToast({ kind: 'error', text });
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [comment, commentMode, chips, ticketId, load]);

  const submitStatus = useCallback(
    async (status: TicketStatus) => {
      if (inFlight.current) return;
      // Resolving without a note is rejected by the API, so collect it first
      // rather than firing a request that always 400s.
      if (statusRequiresResolutionNote(status) && !resolutionNote.trim()) {
        setPendingStatus(status);
        showToast({ kind: 'error', text: 'A resolution note is required to resolve.' });
        return;
      }
      inFlight.current = true;
      setBusy(true);
      try {
        const updated = await changeTicketStatus(
          ticketId,
          status,
          resolutionNote.trim() || undefined
        );
        setPendingStatus(null);
        setResolutionNote('');
        // Trust the server's status, not the one we asked for.
        const applied = updated?.status ?? status;
        dispatch(
          applyStatusChange({
            id: ticketId,
            status: applied,
            // These are always null here, and that is not an oversight to
            // tidy away: POST /tickets/:id/status returns the raw `tickets`
            // row (`changeTicketStatus` in services/ticketService.ts ends in a
            // bare `.returning()`), while statusName/statusColor exist only via
            // the join in the list and detail GET routes. Writing them keeps
            // the optimistic row shape consistent; the CORRECT labels come from
            // the `load()` below.
            //
            // So that refetch is load-bearing, not a wasted round trip.
            // Removing it reintroduces blank status labels.
            statusName: updated?.statusName ?? null,
            statusColor: updated?.statusColor ?? null,
          })
        );
        const refreshed = await load();
        if (!mounted.current) return;
        const label = statusLabel({ status: applied, statusName: updated?.statusName ?? null });
        if (!refreshed) {
          setTicket((prev) => (prev ? { ...prev, ...updated } : prev));
          showToast({ kind: 'error', text: `Marked ${label}, but the ticket could not be refreshed.` });
        } else {
          showToast({ kind: 'success', text: `Marked ${label}` });
        }
      } catch (err: unknown) {
        const apiError = err as { message?: string };
        reportInternalError(err, 'ticket-status');
        if (mounted.current) {
          showToast({ kind: 'error', text: apiError.message || 'Could not change status.' });
        }
      } finally {
        inFlight.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [resolutionNote, ticketId, dispatch, load]
  );

  /**
   * The queue is the source of truth for "how much is unsent", so the depth is
   * re-read from storage rather than incremented locally. On a storage failure
   * the previous depth is kept: reporting zero pending writes would tell a
   * technician their billable minutes are safe when they may not be.
   */
  const refreshQueueDepth = useCallback(async () => {
    try {
      const queued = await readQueue();
      if (mounted.current) dispatch(pendingWritesChanged(queued.length));
    } catch {
      // QueueStorageError — leave the last known depth in place.
    }
  }, [dispatch]);

  useEffect(() => {
    let cancelled = false;
    // Fail soft: a technician must always be able to start a timer. A failed
    // load hides the picker and the start omits workTypeId, so the server
    // applies the ticket category's default work type (#4628 §3.1).
    fetchWorkTypes()
      .then((types) => {
        if (!cancelled) setWorkTypes(types);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setWorkTypes([]);
        if (shouldReportWorkTypeLoadFailure(err)) safeReportInternalError(err, 'ticket-work-types-load');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onStartTimer = useCallback(async (nonBillable = false) => {
    if (timerInFlight.current) return;
    timerInFlight.current = true;
    setTimerBusy(true);
    setTimerNotice(null);
    try {
      const outcome = await startForTicket(
        ticketId,
        {
          startTimer,
          writeLocalTimer,
          clearLocalTimer,
          isConnected: () => connected,
          stamp: stampNow,
        },
        // startForTicket owns the tri-state: undefined is omitted from the start.
        { workTypeId, ...(nonBillable ? { isBillable: false as const } : {}) }
      );
      if (!mounted.current) return;
      // One decision table, shared with the TimerBar — see timerOutcomeEffects.ts.
      const effects = startOutcomeEffects(outcome);
      // `startRunning` may carry a null id: a timer started offline exists only
      // on this device until its span is created, and it still has to tick.
      if (effects.startRunning !== null) dispatch(runningTimerAdopted(effects.startRunning));
      if (effects.accountDenial !== null) dispatch(timeAccessDenied(effects.accountDenial));
      if (effects.refreshQueueDepth) await refreshQueueDepth();
      if (!mounted.current) return;
      setTimerNotice(effects.notice);
      showToast(effects.toast);
      if (effects.offerNonBillable) {
        // #8196: the customer-approval gate refused a billable start. Retrying
        // is the technician's call, so ask rather than silently re-sending.
        Alert.alert('Approval required', APPROVAL_REQUIRED_PROMPT, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Log as non-billable', onPress: () => void onStartTimer(true) },
        ]);
      }
    } finally {
      timerInFlight.current = false;
      if (mounted.current) setTimerBusy(false);
    }
  }, [ticketId, connected, dispatch, refreshQueueDepth, workTypeId]);

  const onStopTimer = useCallback(async () => {
    if (timerInFlight.current) return;
    timerInFlight.current = true;
    setTimerBusy(true);
    setTimerNotice(null);
    try {
      const outcome = await stopRunningTimer(
        { running },
        {
          stopTimer,
          enqueue,
          readLocalTimer,
          clearLocalTimer,
          parkNeedsAttention,
          isConnected: () => connected,
          stamp: stampNow,
        }
      );
      if (!mounted.current) return;
      const effects = stopOutcomeEffects(outcome);
      // A QUEUED stop clears the local timer too: the technician has said the
      // timer is over and the queued write is what makes the server agree.
      if (effects.clearRunning) dispatch(stoppedTimer());
      if (effects.accountDenial !== null) dispatch(timeAccessDenied(effects.accountDenial));
      if (effects.reload) {
        // The stop writes a time-entry activity comment server-side, so the
        // activity list below is stale until this lands.
        void load();
      }
      if (effects.refreshQueueDepth) await refreshQueueDepth();
      // A stop whose clock ran backwards parks a row from THIS screen, so the
      // standing count has to be updated here — not at the next reconnect.
      if (effects.refreshNeedsAttention) {
        const parked = await readNeedsAttention().catch(() => null);
        if (parked !== null && mounted.current) dispatch(needsAttentionChanged(parked.length));
      }
      if (!mounted.current) return;
      setTimerNotice(effects.notice);
      showToast(effects.toast);
      /**
       * #5366. Open the composer on the ticket that was actually being timed.
       *
       * Usually that is this screen, so the composer is simply focused in
       * place. But this Stop button fires for whatever timer is running, not
       * only one started here (the notice above it says as much), so stopping
       * ticket B's timer while reading ticket A must NOT focus A's composer:
       * the note about B's work would be written onto A, and an internal note
       * cannot be moved afterwards. Navigate to B instead — the same thing the
       * TimerBar does, via the same shared decision.
       */
      const composerTicketId = stopComposerTicketId(outcome, running);
      if (composerTicketId === ticketId) {
        setCommentMode('internal');
        focusComposer();
      } else if (composerTicketId !== null) {
        navigateToTicket(composerTicketId, { composeMode: 'internal', focusComposer: true });
      }
    } finally {
      timerInFlight.current = false;
      if (mounted.current) setTimerBusy(false);
    }
  }, [connected, dispatch, refreshQueueDepth, load, running, focusComposer, ticketId]);

  if (loading && !ticket) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={palette.brand.soft} />
      </View>
    );
  }

  if (loadError && !ticket) {
    return (
      <View style={styles.centered}>
        <Text style={styles.error}>{loadError}</Text>
        <Pressable onPress={() => void load()} accessibilityRole="button" style={styles.retry}>
          <Text style={styles.retryText}>Try again</Text>
        </Pressable>
      </View>
    );
  }

  if (!ticket) return null;

  // Only while a resolve is pending. A ticket that is ALREADY resolved offers
  // no Resolve action (transitions allow only open/closed from there) and
  // `changeTicketStatus` discards the note on non-resolving moves, so rendering
  // the input then produces a field whose contents can never be submitted.
  const showResolutionInput = pendingStatus === 'resolved';
  const attachBlocked = attachDisabledReason({ connected, chips });
  const sendable = canSend({ chips, text: comment, busy });
  const isInternal = !isPublicForMode(commentMode);
  const quickStatuses = allowedQuickStatuses(ticket.status, QUICK_STATUS_CANDIDATES);
  // The "ACTIVITY" header counts every row the feed below actually renders —
  // person comments AND system rows (status changes, assignments, time
  // entries) — via the same predicate the render loop uses to skip blank
  // system rows (see `isVisibleActivityEntry`). It must not diverge from
  // what's on screen: a prior version counted only non-system comments while
  // the list rendered system rows too, so the header undercounted.
  const activityCount = visibleActivityCount(ticket.comments);
  // Null when the ticket has no internal number (hand-inserted rows only);
  // hide the reference rather than invent one, as the web queue does.
  const ref = ticketRef(ticket);
  const opening = openingLine(ticket);

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      // iOS is handled by `automaticallyAdjustKeyboardInsets` on the
      // ScrollView below; leaving this enabled too would double-count the
      // keyboard height and open a blank band above it.
      enabled={Platform.OS !== 'ios'}
    >
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        // Drag the list down to dismiss the keyboard (the chat list already
        // does this); there is no Done button on a multiline iOS keyboard.
        keyboardDismissMode="interactive"
        // iOS: UIScrollView adds the keyboard's height to the bottom content
        // inset natively, so the composer / submit button — which live at the
        // END of this scroll content — can always be scrolled clear of it.
        // KeyboardAvoidingView's padding never gave scroll room, only a
        // shorter viewport, and with a 32pt bottom pad the last field sat
        // under a ~300pt keyboard with nowhere to go.
        automaticallyAdjustKeyboardInsets
      >
        <View style={styles.header}>
          {ref ? <Text style={styles.ref}>{ref}</Text> : null}
          <View style={[styles.priorityDot, { backgroundColor: priorityColor(ticket.priority) }]} />
          <Text style={styles.priority}>{priorityLabel(ticket.priority)}</Text>
        </View>
        <Text style={styles.subject}>{ticket.subject}</Text>
        <Text style={styles.meta}>
          {statusLabel(ticket)}
          {ticket.orgName ? ` · ${ticket.orgName}` : ''}
          {ticket.deviceHostname ? ` · ${ticket.deviceHostname}` : ''}
        </Text>
        {ticket.assigneeName ? (
          <Text style={styles.metaDim}>Assigned to {ticket.assigneeName}</Text>
        ) : (
          <Text style={styles.metaDim}>Unassigned</Text>
        )}
        {/*
          #5367: who the ticket is FOR. Hidden rather than shown empty when the
          ticket names nobody — most agent/alert-raised tickets have no
          requester at all, and a bare "Requester:" reads as a load failure.
        */}
        {requesterLabel(ticket) ? (
          <Text style={styles.metaDim}>Requester {requesterLabel(ticket)}</Text>
        ) : null}

        {ticket.assist?.entryPoint !== 'technician' && ticket.description ? (
          <View style={styles.card}>
            <Text style={styles.body}>{ticket.description}</Text>
          </View>
        ) : null}

        <Text style={styles.sectionHeader}>STATUS</Text>
        <View style={styles.statusRow}>
          {/* Always shown, selected — previously only the possible TRANSITIONS
              rendered, so the ticket's own current status (including "New",
              which is never a legal transition target) never appeared as a
              chip at all (#5105). */}
          <View
            accessibilityRole="text"
            accessibilityLabel={`Current status: ${statusLabel(ticket)}`}
            style={[styles.statusChip, styles.statusChipActive]}
          >
            <Text style={[styles.statusChipText, styles.statusChipTextActive]}>
              {statusLabel(ticket)}
            </Text>
          </View>
          {quickStatuses.map((status) => (
            <Pressable
              key={status}
              onPress={() => void submitStatus(status)}
              disabled={busy}
              accessibilityRole="button"
              accessibilityState={{ disabled: busy }}
              style={styles.statusChip}
            >
              <Text style={styles.statusChipText}>
                {statusLabel({ status, statusName: null })}
              </Text>
            </Pressable>
          ))}
        </View>
        {quickStatuses.length === 0 ? (
          <Text style={styles.metaDim}>No other status changes available from here.</Text>
        ) : null}

        {showResolutionInput ? (
          <TextInput
            value={resolutionNote}
            onChangeText={setResolutionNote}
            placeholder="Resolution note (required to resolve)"
            placeholderTextColor={palette.dark.textLo}
            multiline
            style={styles.input}
            accessibilityLabel="Resolution note"
          />
        ) : null}

        <Text style={styles.sectionHeader}>TIME</Text>
        {timeDenial ? (
          // Not a generic failure: the technician is told which wall they hit
          // and whether an administrator can move it.
          <Text style={styles.timeDenied} accessibilityRole="text">
            {timeDenial.message}
          </Text>
        ) : (
          <>
            {!shouldShowWorkTypePicker(running, ticketId) ? null : (
              // Priced at START (§3.7), so the choice only matters before the
              // tap; a running timer's work type is edited from the web.
              <WorkTypePicker
                workTypes={workTypes}
                value={workTypeId}
                onChange={setWorkTypeId}
                disabled={timerBusy}
                testID="start-timer-work-type"
              />
            )}
            <Pressable
              onPress={() => (running ? void onStopTimer() : void onStartTimer())}
              disabled={timerBusy}
              accessibilityRole="button"
              accessibilityLabel={running ? 'Stop timer' : 'Start timer on this ticket'}
              accessibilityState={{ disabled: timerBusy }}
              style={[styles.timerButton, timerBusy && styles.submitDisabled]}
            >
              <Text style={styles.timerButtonText}>
                {timerBusy ? 'Working…' : running ? 'Stop timer' : 'Start timer'}
              </Text>
            </Pressable>
            {/* #8211: renders nothing unless the partner flag is on, this user may
                pin sites, and the ticket's org has an unpinned site. */}
            <SitePinButton orgId={ticket?.orgId ?? null} />
            {running && running.ticketId !== ticketId ? (
              // `startTimer` auto-stops the caller's previous timer before
              // inserting (timeEntryService.ts), so starting here silently
              // closes the other ticket's entry. Say so before the tap.
              <Text style={styles.metaDim}>
                A timer is running on another ticket. Starting here stops that one.
              </Text>
            ) : null}
            {running && running.ticketId === ticketId ? (
              <Text style={styles.metaDim}>
                {running.id === null
                  ? 'Timer running on this ticket — not yet synced.'
                  : 'Timer running on this ticket.'}
              </Text>
            ) : null}
            {!connected ? (
              <Text style={styles.metaDim}>Offline — time is saved and synced later.</Text>
            ) : null}
            {timerNotice ? <Text style={styles.timerNotice}>{timerNotice}</Text> : null}
          </>
        )}

        <Text style={styles.sectionHeader}>
          ACTIVITY{activityCount ? ` (${activityCount})` : ''}
        </Text>
        {opening ? <Text style={styles.metaDim}>{opening}</Text> : null}
        {/* Gate on the rendered count, not the raw array: a ticket whose only
            rows are blank system entries would otherwise show the header over
            nothing at all. */}
        {activityCount === 0 ? (
          <Text style={styles.metaDim}>No comments yet.</Text>
        ) : (
          ticket.comments.map((c) => {
            const isSystem = Boolean(c.commentType && SYSTEM_COMMENT_TYPES.has(c.commentType));
            // A system row with no content carries no information — it has
            // no author chip or subject line to anchor it, so rendering it
            // blank reads as a bug (observed live: a row with only a "10w
            // ago" timestamp and no text). Skip it rather than render it
            // empty; `activityCount` above is computed the same way so the
            // header stays consistent with what's actually on screen.
            if (isSystem && !isVisibleActivityEntry(c)) return null;
            if (isSystem) {
              // Activity entries are not comments: no author chip, no INTERNAL
              // badge (they are non-public by nature), and dimmed.
              return (
                <View key={c.id} onLayout={e => recordPosition(c.id, e.nativeEvent.layout.y)} style={styles.activityRow}>
                  <Text style={styles.activityText}>{c.content}</Text>
                  <Text style={styles.metaDim}>{relativeTime(c.createdAt)}</Text>
                </View>
              );
            }
            return (
            <View key={c.id} onLayout={e => recordPosition(c.id, e.nativeEvent.layout.y)} style={styles.card}>
              <View style={styles.commentHeader}>
                <Text style={styles.commentAuthor}>{commentMeta(c, Date.now())}</Text>
              </View>
              {c.deleted ? (
                // The API blanks `content` for soft-deleted comments and flags
                // them instead of omitting the row. Without this branch the
                // card renders as an empty bubble, which reads as a bug.
                <Text style={styles.deletedComment}>Comment deleted</Text>
              ) : (
                <>
                  {!c.isPublic ? <Text style={styles.internal}>INTERNAL</Text> : null}
                  {/* An attachment-only comment arrives with empty content; the
                      Text renders nothing rather than an empty line. */}
                  {c.content ? <Text style={styles.body}>{c.content}</Text> : null}
                  <CommentAttachments
                    ticketId={ticketId}
                    attachments={c.attachments}
                    onOpenImage={(attachment) =>
                      navigation.navigate('AttachmentViewer', {
                        ticketId,
                        attachmentId: attachment.id,
                        contentType: attachment.contentType,
                        filename: attachment.originalFilename,
                      })
                    }
                    onOpenDocument={(attachment) => void openAttachment(attachment)}
                  />
                </>
              )}
            </View>
            );
          })
        )}

        <AssistLiveBar live={live} />

        {/* The whole composer is wrapped so the internal wash covers every
            control that belongs to the pending comment — a tint on the text
            field alone reads as a styling quirk, a tinted panel reads as a
            mode. */}
        <View
          style={[styles.composer, isInternal && styles.composerInternal]}
        >
          <View style={styles.modeTabs} accessibilityRole="tablist">
            {COMMENT_MODES.map((mode) => {
              const active = commentMode === mode;
              return (
                <Pressable
                  key={mode}
                  onPress={() => setCommentMode(mode)}
                  accessibilityRole="tab"
                  accessibilityLabel={modeTabLabel(mode)}
                  accessibilityState={{ selected: active }}
                  style={[
                    styles.modeTab,
                    active && (mode === 'internal' ? styles.modeTabInternal : styles.modeTabReply),
                  ]}
                >
                  <Text
                    style={[
                      styles.modeTabText,
                      active &&
                        (mode === 'internal'
                          ? styles.modeTabTextInternal
                          : styles.modeTabTextReply),
                    ]}
                  >
                    {modeTabLabel(mode)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {/* Spelled out rather than implied by colour: the wash is invisible
              to a technician who cannot distinguish it, the sentence is not. */}
          {isInternal ? <Text style={styles.internalBanner}>{internalBannerText}</Text> : null}

          <TextInput
            ref={composerRef}
            value={comment}
            onChangeText={setComment}
            placeholder={composerPlaceholder(commentMode)}
            placeholderTextColor={palette.dark.textLo}
            multiline
            style={[styles.input, styles.composerInput]}
            accessibilityLabel={composerPlaceholder(commentMode)}
          />

          <View style={styles.attachRow}>
            {ATTACH_ACTIONS.map(({ key, label, pick }) => (
              <Pressable
                key={key}
                onPress={() =>
                  void handlePick(
                    () => pick(remainingSlots(chips)),
                    PERMISSION_CAPABILITY_NAME[key] ?? label
                  )
                }
                disabled={attachBlocked !== null}
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ disabled: attachBlocked !== null }}
                style={[styles.attachButton, attachBlocked !== null && styles.submitDisabled]}
              >
                <Text style={styles.attachButtonText}>{label}</Text>
              </Pressable>
            ))}
          </View>
          {/* Says WHY, not just that it is unavailable — "Attachments need a
              connection" is actionable, a greyed button is not. */}
          {attachBlocked ? <Text style={styles.metaDim}>{attachBlocked}</Text> : null}

          {chips.map((chip) => (
            <AttachmentChip
              key={chip.localId}
              chip={chip}
              onRetry={retryChip}
              onRemove={(localId) => applyChips((prev) => removeChip(prev, localId))}
            />
          ))}

          <Pressable
            onPress={() => void submitComment()}
            disabled={!sendable}
            accessibilityRole="button"
            accessibilityState={{ disabled: !sendable }}
            style={[styles.submit, isInternal && styles.submitInternal, !sendable && styles.submitDisabled]}
          >
            {/* The idle label names the consequence ("Send reply" / "Add
                internal note"); the in-flight labels stay generic because at
                that point the visibility is already decided. */}
            <Text style={[styles.submitText, isInternal && styles.submitTextInternal]}>
              {sendButtonLabel({ chips, busy, idleLabel: submitLabel(commentMode) })}
            </Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.dark.bg0 },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.dark.bg0,
    padding: spacing['6'],
  },
  content: { padding: spacing['4'], paddingBottom: spacing['16'] },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing['2'] },
  ref: { ...type.monoMd, color: palette.dark.textMd },
  priorityDot: { width: 8, height: 8, borderRadius: radii.full },
  priority: { ...type.meta, color: palette.dark.textMd },
  subject: { ...type.title, color: palette.dark.textHi, marginTop: spacing['2'] },
  meta: { ...type.meta, color: palette.dark.textMd, marginTop: spacing['2'] },
  metaDim: { ...type.meta, color: palette.dark.textLo, marginTop: spacing['1'] },
  sectionHeader: {
    ...type.metaCaps,
    color: palette.dark.textLo,
    marginTop: spacing['6'],
    marginBottom: spacing['2'],
  },
  card: {
    backgroundColor: palette.dark.bg1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    padding: spacing['3'],
    marginTop: spacing['2'],
  },
  body: { ...type.body, color: palette.dark.textHi },
  commentHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  commentAuthor: { ...type.meta, color: palette.dark.textMd },
  internal: { ...type.metaCaps, color: palette.warning.base, marginTop: spacing['1'] },
  deletedComment: { ...type.body, color: palette.dark.textLo, fontStyle: 'italic' },
  activityRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing['2'],
    paddingVertical: spacing['2'],
    paddingHorizontal: spacing['1'],
  },
  activityText: { ...type.meta, color: palette.dark.textLo, flexShrink: 1 },
  statusRow: { flexDirection: 'row', gap: spacing['2'], flexWrap: 'wrap' },
  statusChip: {
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['2'],
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: palette.dark.border,
    backgroundColor: palette.dark.bg1,
  },
  statusChipActive: { backgroundColor: palette.brand.deep, borderColor: palette.brand.base },
  statusChipText: { ...type.meta, color: palette.dark.textMd },
  statusChipTextActive: { color: palette.dark.textHi },
  input: {
    ...type.body,
    color: palette.dark.textHi,
    backgroundColor: palette.dark.bg1,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    padding: spacing['3'],
    marginTop: spacing['2'],
    minHeight: 88,
    textAlignVertical: 'top',
  },
  // The composer panel. In reply mode it is a plain card; in internal mode the
  // amber wash and border make the whole pending comment read as private, the
  // same signal `styles.internal` already gives a posted internal note.
  composer: {
    marginTop: spacing['4'],
    padding: spacing['3'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    backgroundColor: palette.dark.bg1,
  },
  composerInternal: {
    borderColor: palette.warning.base,
    // Same amber as palette.warning.base at low alpha; RN has no colour-mix,
    // so the wash is written out rather than derived.
    backgroundColor: 'rgba(219,168,74,0.12)',
  },
  // One step lighter than the panel so the field still reads as a field once
  // the composer has a surface of its own.
  composerInput: { backgroundColor: palette.dark.bg2, marginTop: 0 },
  modeTabs: { flexDirection: 'row', gap: spacing['2'], marginBottom: spacing['3'] },
  modeTab: {
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['2'],
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  modeTabReply: { backgroundColor: palette.brand.deep, borderColor: palette.brand.base },
  modeTabInternal: {
    backgroundColor: 'rgba(219,168,74,0.20)',
    borderColor: palette.warning.base,
  },
  modeTabText: { ...type.meta, color: palette.dark.textMd },
  modeTabTextReply: { color: palette.dark.textHi },
  modeTabTextInternal: { color: palette.warning.base },
  internalBanner: { ...type.meta, color: palette.warning.base, marginBottom: spacing['2'] },
  submit: {
    marginTop: spacing['3'],
    paddingVertical: spacing['3'],
    borderRadius: radii.md,
    backgroundColor: palette.brand.base,
    alignItems: 'center',
  },
  submitInternal: { backgroundColor: palette.warning.base },
  submitTextInternal: { color: palette.warning.onBase },
  submitDisabled: { opacity: 0.5 },
  attachRow: { flexDirection: 'row', gap: spacing['2'], marginTop: spacing['2'] },
  attachButton: {
    flex: 1,
    paddingVertical: spacing['2'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
    backgroundColor: palette.dark.bg1,
    alignItems: 'center',
  },
  attachButtonText: { ...type.meta, color: palette.dark.textMd },
  timerButton: {
    marginTop: spacing['2'],
    paddingVertical: spacing['3'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.brand.base,
    backgroundColor: palette.brand.deep,
    alignItems: 'center',
  },
  timerButtonText: { ...type.bodyMd, color: palette.dark.textHi },
  timerNotice: { ...type.meta, color: palette.deny.base, marginTop: spacing['2'] },
  timeDenied: { ...type.meta, color: palette.warning.base, marginTop: spacing['1'] },
  submitText: { ...type.bodyMd, color: palette.dark.textHi },
  error: { ...type.body, color: palette.deny.base, textAlign: 'center' },
  retry: {
    marginTop: spacing['4'],
    paddingHorizontal: spacing['4'],
    paddingVertical: spacing['2'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
  },
  retryText: { ...type.meta, color: palette.dark.textHi },
});
