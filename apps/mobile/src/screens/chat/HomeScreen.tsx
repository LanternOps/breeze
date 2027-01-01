import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  AppState,
  type AppStateStatus,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import * as Sentry from '@sentry/react-native';

import { store, useAppDispatch, useAppSelector } from '../../store';
import { useToast } from '../../components/toast/ToastHost';
import {
  addPendingAssistantMessage,
  addUserMessage,
  appendDelta,
  appendToolEvent,
  assistantMessageStarted,
  catchUpFailed,
  failAssistantMessage,
  finishAssistantMessage,
  loadHistory,
  messageNotSent,
  offerInNewChat,
  planDecision,
  planNoLongerPending,
  planProposed,
  planInput,
  planStreamEvent,
  reconcileHistory,
  resetChat,
  sessionCreated,
  setError,
  setInFlightTool,
  setStatus,
  setTurnModel,
  turnRerun,
  unsentChanged,
  unsentRemoved,
  userMessageStored,
} from '../../store/aiChatSlice';
import { useApprovalTheme, spacing, type } from '../../theme';
import {
  abortAiPlan,
  AiHttpError,
  continueAiSession,
  createAiSession,
  decideAiPlan,
  getAiSessionMessages,
  interruptAiSession,
  streamChat,
  StreamHttpError,
  type AiStreamEvent,
  type SseStreamHandle,
} from '../../services/aiChat';

import { fetchAlerts } from '../../store/alertsSlice';
import { shouldRefreshAlerts, type AlertRefreshTrigger } from './homeAlertsRefresh';
import { fetchOne as fetchApprovalOne, setFocus as setApprovalFocus } from '../../store/approvalsSlice';
import { track } from '../../lib/analytics';
import { reportInternalError } from '../../lib/errorReporting';
import { ChatHeader } from './components/ChatHeader';
import { ColdOpenChips } from './components/ColdOpenChips';
import { Composer } from './components/Composer';
import { UnsentMessages } from './components/UserMessage';
import { ContinuationPrompt } from './components/ContinuationPrompt';
import { ConversationList } from './components/ConversationList';
import { HomeFleetStrip } from './components/HomeFleetStrip';
import { ModelPicker } from './components/ModelPicker';
import { SessionsSheet } from './components/SessionsSheet';
import { SettingsSheet } from './components/SettingsSheet';
import type { ChatMessage } from '../../store/aiChatSlice';
import { historyToMessages } from './historyAdapter';
import {
  CONTINUATION_FAILED,
  CONTINUATION_OPEN_FAILED,
  FIRST_SEND_MENU_CAP_MS,
  classifySendFailure,
  continuationStep,
  firstSendMenuWait,
  parseTurnModel,
  sessionCreateFailure,
  withinCap,
  type ModelChoice,
} from './modelPicker';
import { isPlanTool, parsePlanSteps, planDecisionFailure, PLAN_POLICY_REFUSED_MESSAGE } from './planState';
import {
  classifyRefusal,
  failureToAnnounce,
  isStreamLostError,
  isTurnComplete,
  isTurnSettlingError,
  lacksSentMessage,
  matchStored,
  questionOf,
  retryStep,
  transcriptSignature,
  waitingMessages,
} from './turnState';
import { useChatModelPicker } from './useChatModelPicker';

/** Catch-up poll cadence while the server is still writing the turn. */
const RECONCILE_POLL_MS = 3_000;
/**
 * Upper bound on catch-up polls. The server's own approval wait budget is 5
 * minutes (APPROVAL_WAIT_BUDGET_MS, aiAgentSdk.ts); beyond that the turn has
 * concluded one way or another and further polling is just battery.
 */
const RECONCILE_MAX_POLLS = 100;
/** How long to wait before retrying a 409 "wrapping up the previous turn". */
const SETTLE_RETRY_MS = 2_500;
const ANSWER_RUNNING = 'Wait for this answer to finish, or stop it.';
const CHAT_OPENING = 'Your message is on its way to a new chat.';
const STILL_CHECKING = 'Still checking this message. Try again in a moment.';

/** What the turn on screen knows about itself that the store does not. */
interface TurnContext {
  /** The server took the message: an event of its stream arrived. */
  accepted: boolean;
  /** Stop was pressed. */
  stopRequested: boolean;
  /** Stop was pressed before the server had started on the turn; ask again once it has. */
  stopAgain: boolean;
  /** A turn that runs again: the stored conversation before it, and why it had failed. */
  rerun?: { signature: string; code?: string };
}

const newTurn = (rerun?: TurnContext['rerun']): TurnContext =>
  ({ accepted: false, stopRequested: false, stopAgain: false, rerun });

/** The conversation as it is now, not as it was when a callback was made. */
const chat = () => store.getState().aiChat;
const isBusy = () => chat().status === 'streaming' || chat().status === 'creating-session';

export function HomeScreen() {
  const insets = useSafeAreaInsets();
  const [headerHeight, setHeaderHeight] = useState(0);
  const theme = useApprovalTheme('dark');
  const dispatch = useAppDispatch();

  const sessionId = useAppSelector((s) => s.aiChat.sessionId);
  const messages = useAppSelector((s) => s.aiChat.messages);
  const status = useAppSelector((s) => s.aiChat.status);
  const error = useAppSelector((s) => s.aiChat.error);
  const inFlightTool = useAppSelector((s) => s.aiChat.inFlightTool);
  const streamingMessageId = useAppSelector((s) => s.aiChat.streamingMessageId);
  const allUnsent = useAppSelector((s) => s.aiChat.unsent);
  const unsent = useMemo(() => allUnsent.filter((m) => m.sessionId === sessionId), [allUnsent, sessionId]);
  const { show: showToast } = useToast();

  const streamHandleRef = useRef<SseStreamHandle | null>(null);
  /** Say that something did not work. The toast is read out by itself. */
  const tell = useCallback((text: string) => showToast({ kind: 'error', text }), [showToast]);
  const turnRef = useRef<TurnContext>(newTurn());
  /** Only the newest catch-up may write; an older one drops its answer. */
  const reconcileRunRef = useRef(0);
  /** Only the newest pick in History may open its conversation. */
  const openRunRef = useRef(0);
  const retryingRef = useRef(false);
  /** Where the message behind the continuation prompt stands: among the unsent ones, or stored with a failed answer. */
  const parkedRef = useRef<{ unsentId?: string; answerId?: string } | null>(null);
  /** The parked message is being taken to a new chat: nothing else may send it. */
  const continuingRef = useRef(false);
  const [stopping, setStopping] = useState(false);
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alertsFetchedAtRef = useRef(0);
  // Keeps the header StatusPill's alerts slice fresh on every trigger the
  // fleet strip's data can change on (#8890). Failures are intentional no-ops.
  const refreshAlerts = useCallback(
    (trigger: AlertRefreshTrigger) => {
      const since = Date.now() - alertsFetchedAtRef.current;
      if (!shouldRefreshAlerts(trigger, since)) return;
      alertsFetchedAtRef.current = Date.now();
      dispatch(fetchAlerts()).unwrap().catch(() => undefined);
    },
    [dispatch],
  );
  const settleRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Bumped on every send / new chat / session switch / unmount. Async work
   * that started under an older generation (a catch-up fetch, a settle
   * retry) must not write into the turn that replaced it.
   */
  const turnGenRef = useRef(0);
  // Read by the mount/foreground effects without re-subscribing on every change.
  const statusRef = useRef(status);
  statusRef.current = status;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  /** Cancel every pending async continuation of the current turn. */
  const cancelTurnWork = useCallback(() => {
    turnGenRef.current += 1;
    openRunRef.current += 1;
    streamHandleRef.current?.abort();
    streamHandleRef.current = null;
    if (reconcileTimerRef.current) clearTimeout(reconcileTimerRef.current);
    reconcileTimerRef.current = null;
    if (settleRetryTimerRef.current) clearTimeout(settleRetryTimerRef.current);
    settleRetryTimerRef.current = null;
  }, []);
  const [draft, setDraft] = useState<string | undefined>(undefined);
  // W05: the composer's model menu, and a switch parked for a continuation.
  const picker = useChatModelPicker();
  // The callbacks below read the picker through a ref: its object identity
  // changes on every picker state change, and depending on it would tear
  // down and re-subscribe the AppState listener (losing its `previous`) on
  // every menu load or pick. Its action functions are stable.
  const pickerRef = useRef(picker);
  pickerRef.current = picker;
  const [continuing, setContinuing] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const userName = useAppSelector((s) => s.auth.user?.name);

  // Abort any in-flight stream when the screen unmounts (signed out, killed).
  useEffect(() => cancelTurnWork, [cancelTurnWork]);

  /** Ask the server to stop the answer on screen. What was written stays. */
  const stopAnswer = useCallback(
    async (sid: string) => {
      const gen = turnGenRef.current;
      const turn = turnRef.current;
      turn.stopRequested = true;
      setStopping(true);
      const res = await interruptAiSession(sid);
      // The answer ended, or the chat changed, while the request was out.
      if (gen !== turnGenRef.current || turn !== turnRef.current || chat().status !== 'streaming') {
        setStopping(false);
        return;
      }
      if (!res.ok && res.status === 409 && streamHandleRef.current && !turn.accepted) {
        // Not started yet: the first event asks again, and the button keeps saying so.
        turn.stopAgain = true;
        return;
      }
      setStopping(false);
      if (res.ok) return;
      // With no live stream, the catch-up is what ends the turn on screen.
      if (res.status === 409 && !streamHandleRef.current) return;
      turn.stopRequested = false;
      tell('Could not stop the answer. Try again.');
      if (res.status !== 0) reportInternalError(new Error(`interrupt failed: ${res.status} ${res.error}`), 'ai-chat-stop');
    },
    [tell],
  );

  /**
   * Catch up from the server's persisted transcript when the live stream is
   * gone. The turn keeps running server-side whatever happens to this socket
   * (the HTTP handler is only a subscriber to the session's event bus), so
   * everything it produced is in `GET /ai/sessions/:id`. Polls while the
   * transcript is still partial, e.g. a tool blocked on an approval.
   */
  const reconcileFromServer = useCallback(
    async (sid: string, attempt = 0, previousSignature: string | null = null, run = ++reconcileRunRef.current) => {
      if (reconcileTimerRef.current) clearTimeout(reconcileTimerRef.current);
      reconcileTimerRef.current = null;
      const gen = turnGenRef.current;
      const current = () => gen === turnGenRef.current && run === reconcileRunRef.current && chat().sessionId === sid;
      const turn = turnRef.current;
      const failure = { code: turn.rerun?.code, beforeRerun: turn.rerun?.signature };
      try {
        const { session, messages: rows, lastTurnModel } = await getAiSessionMessages(sid);
        // A send, new chat or session switch superseded this catch-up.
        if (!current()) return;
        const msgs = historyToMessages(rows, lastTurnModel);
        const signature = transcriptSignature(msgs);
        // Nothing is decided until the transcript has stopped changing between
        // two polls: a tool_result can be persisted a beat before the model's
        // follow-up text, and a message can be stored a beat after its
        // connection broke. Either instant looks final.
        const settled = signature === previousSignature;
        // After a second run, the same conversation as before it means that the
        // old answer is still the last one: no reply to this run is there yet.
        const noNews = turn.rerun !== undefined && turn.rerun.signature === signature;
        if (settled && noNews && !turn.accepted) {
          // The second run never reached the server: its failed answer is
          // still what it was, and still offers the retry.
          dispatch(reconcileHistory({ sessionId: sid, messages: msgs, complete: true, orgId: session?.orgId }));
          dispatch(catchUpFailed({ error: 'The connection was lost. Tap to retry.', ...failure }));
          return;
        }
        const lacking = lacksSentMessage(chat(), sid, msgs);
        if (turn.stopAgain && !lacking) {
          turn.stopAgain = false;
          void stopAnswer(sid);
        }
        const complete = settled && ((isTurnComplete(msgs) && !noNews) || (turn.stopRequested && !turn.stopAgain) || lacking);
        dispatch(reconcileHistory({ sessionId: sid, messages: msgs, complete, orgId: session?.orgId }));
        if (complete) {
          // The stream that would have committed a pick is gone: re-read the
          // chat's stamped choice instead.
          const p = pickerRef.current;
          if (p.selection()) void p.load({ sessionId: sid });
          refreshAlerts('turn_done');
          return;
        }
        if (attempt >= RECONCILE_MAX_POLLS) {
          dispatch(catchUpFailed({ error: 'Lost track of this reply. Tap to retry.', ...failure }));
          return;
        }
        reconcileTimerRef.current = setTimeout(() => {
          void reconcileFromServer(sid, attempt + 1, signature, run);
        }, RECONCILE_POLL_MS);
      } catch (err) {
        if (!current()) return;
        reportInternalError(err, 'ai-chat-reconcile');
        dispatch(catchUpFailed({ error: 'Could not reconnect to this conversation. Tap to retry.', ...failure }));
      }
    },
    [dispatch, refreshAlerts, stopAnswer],
  );

  /** Show a conversation that was just read, then make sure it has stopped changing. */
  const followTranscript = useCallback(
    (sid: string, server: ChatMessage[], orgId?: string | null) => {
      turnRef.current = newTurn();
      const run = ++reconcileRunRef.current;
      dispatch(reconcileHistory({ sessionId: sid, messages: server, complete: false, orgId }));
      if (reconcileTimerRef.current) clearTimeout(reconcileTimerRef.current);
      reconcileTimerRef.current = setTimeout(() => {
        void reconcileFromServer(sid, 1, transcriptSignature(server), run);
      }, RECONCILE_POLL_MS);
    },
    [dispatch, reconcileFromServer],
  );

  // A remount mid-turn (the approval takeover used to unmount this screen;
  // a JS relaunch still can) leaves Redux saying "streaming" with no socket
  // behind it. Catch up rather than sit on RUNNING forever.
  useEffect(() => {
    const sid = sessionIdRef.current;
    if (statusRef.current === 'streaming' && sid && !streamHandleRef.current) {
      void reconcileFromServer(sid);
    }
    if (statusRef.current === 'creating-session') {
      const waiting = chat().messages.find((m) => m.role === 'user' && m.unconfirmed);
      if (waiting) dispatch(messageNotSent({ id: waiting.id, reason: null }));
      else dispatch(setStatus('idle'));
    }
    // W05: this chat's model menu (or a new chat's, from the caller's org).
    void pickerRef.current.load({ sessionId: sid });
    // Mount only.
  }, []);

  // iOS suspends the XHR after ~30s in the background, and the resume does
  // not always deliver an `onerror`. On a real background→active transition
  // (not the 'inactive' blip of a Face ID sheet) drop the socket and catch up
  // from the transcript — the server never stopped.
  useEffect(() => {
    let previous: AppStateStatus = AppState.currentState ?? 'active';
    const sub = AppState.addEventListener('change', (next) => {
      const wasBackground = previous === 'background';
      previous = next;
      if (!wasBackground || next !== 'active') return;
      refreshAlerts('foreground');
      const sid = sessionIdRef.current;
      if (statusRef.current !== 'streaming' || !sid) return;
      // Nothing is running on the server: the message waits for its second try.
      if (settleRetryTimerRef.current) return;
      streamHandleRef.current?.abort();
      streamHandleRef.current = null;
      void reconcileFromServer(sid);
    });
    return () => sub.remove();
  }, [reconcileFromServer, refreshAlerts]);

  // Refresh alerts whenever the Home tab gains focus, not just on first
  // mount. Keeps the StatusPill from going stale after a tab switch.
  // Failures are intentional no-ops; the pill falls back to "all clear".
  useFocusEffect(
    useCallback(() => {
      refreshAlerts('focus');
    }, [refreshAlerts]),
  );

  const handleStop = useCallback(() => {
    const sid = chat().sessionId;
    if (!sid || chat().status !== 'streaming') return;
    if (settleRetryTimerRef.current) {
      // Still waiting for the previous answer: this message never left.
      clearTimeout(settleRetryTimerRef.current);
      settleRetryTimerRef.current = null;
      const question = questionOf(chat().messages, chat().streamingMessageId ?? '');
      if (question?.unconfirmed) dispatch(messageNotSent({ id: question.id, reason: 'Stopped before it was sent.' }));
      else {
        const { rerun } = turnRef.current;
        dispatch(catchUpFailed({ error: 'Stopped.', code: rerun?.code, beforeRerun: rerun?.signature }));
      }
      return;
    }
    void stopAnswer(sid);
  }, [dispatch, stopAnswer]);

  // A turn that ended needs no Stop, whatever became of the request.
  useEffect(() => {
    if (status !== 'streaming') setStopping(false);
  }, [status]);

  const beginStream = useCallback(
    (
      sid: string,
      content: string,
      turn: { userMessageId: string; model?: ModelChoice; rerun?: TurnContext['rerun'] },
      retry?: { assistantId: string },
    ) => {
      const assistantId = retry?.assistantId ?? `m-${Date.now()}-a`;
      const { model, userMessageId } = turn;
      // The 409 wait below comes back here with the same turn: a Stop pressed meanwhile still counts.
      if (!retry) turnRef.current = newTurn(turn.rerun);
      const context = turnRef.current;
      let failed = false;
      // Another screen can open a conversation (the search in Systems): this
      // stream has nothing to say there, and its message was set aside.
      const elsewhere = () => {
        if (chat().sessionId === sid) return false;
        cancelTurnWork();
        return true;
      };
      const picker = pickerRef.current;
      // The pick that rode on this turn is the chat's choice once the turn ran.
      // Reference check: a pick changed since (the menu is disabled mid-turn,
      // but be exact) is not what ran.
      const commitPick = () => {
        if (model && picker.selection() === model) picker.commit();
      };
      if (!retry) picker.setSuggested([]);
      if (!retry) {
        dispatch(addPendingAssistantMessage({ id: assistantId, sentAt: new Date().toISOString() }));
      }

      streamHandleRef.current = streamChat({
        sessionId: sid,
        content,
        model,
        retry: turn.rerun !== undefined,
        onEvent: (ev: AiStreamEvent) => {
          if (elsewhere()) return;
          if (!context.accepted) {
            // The server stores the message before it opens the stream.
            context.accepted = true;
            dispatch(userMessageStored({ id: userMessageId }));
            if (context.stopAgain) {
              context.stopAgain = false;
              void stopAnswer(sid);
            }
          }
          switch (ev.type) {
            case 'message_start':
              // Each model message of the turn gets its own row, as the server
              // persists it (#8888). Its id is informational; the slice keeps
              // addressing the turn by `assistantId`.
              dispatch(assistantMessageStarted({ turnId: assistantId, sentAt: new Date().toISOString() }));
              break;
            case 'content_delta':
              dispatch(appendDelta({ id: assistantId, delta: ev.delta }));
              // Once content begins, the in-flight tool caption (if any)
              // collapses — content has resumed.
              dispatch(setInFlightTool(null));
              break;
            case 'tool_use_start': {
              const input =
                ev.input && typeof ev.input === 'object'
                  ? (ev.input as Record<string, unknown>)
                  : undefined;
              dispatch(setInFlightTool({ toolUseId: ev.toolUseId, toolName: ev.toolName, input }));
              dispatch(appendToolEvent({
                messageId: assistantId,
                event: { toolUseId: ev.toolUseId, toolName: ev.toolName, state: 'started', input },
              }));
              // Plan-first approval mode: the card appears now and fills in
              // when plan_approval_required brings the steps.
              if (isPlanTool(ev.toolName)) {
                dispatch(planProposed({ messageId: assistantId, toolUseId: ev.toolUseId }));
              }
              break;
            }
            case 'tool_result':
              // The slice merges by toolUseId; the prior `tool_use_start`
              // dispatch already wrote the toolName, so the placeholder
              // here is only used if events arrive out of order.
              dispatch(appendToolEvent({
                messageId: assistantId,
                event: {
                  toolUseId: ev.toolUseId,
                  toolName: 'tool',
                  state: 'completed',
                  output: ev.output,
                  isError: ev.isError ?? false,
                  handoff: ev.handoff,
                },
              }));
              dispatch(setInFlightTool(null));
              break;
            case 'tool_use_input':
              dispatch(planInput({ messageId: assistantId, toolUseId: ev.toolUseId, input: ev.input }));
              break;
            case 'message_end':
              break;
            case 'plan_approval_required':
              // Steps the app cannot read would leave the server waiting on
              // a card with no buttons; the card falls back to Reject-only
              // (planState.unreadable) and the contract drift is reported.
              if (parsePlanSteps(ev.steps).length === 0) {
                reportInternalError(new Error('plan_approval_required with unreadable steps'), 'ai-plan-steps');
              }
              dispatch(planStreamEvent({ messageId: assistantId, event: ev }));
              break;
            case 'plan_step_start':
            case 'plan_step_complete':
            case 'plan_complete':
              // In-chat only: the server creates no approval_requests row and
              // sends no push for a plan, so the PlanCard is its only answer.
              dispatch(planStreamEvent({ messageId: assistantId, event: ev }));
              break;
            case 'approval_required':
              // When approvalRequestId is present (server linked the AI tool execution
              // to an approval_requests row), surface the takeover immediately by
              // focusing the approvals slice. ApprovalGate watches focusId and renders
              // ApprovalScreen on top of everything. The parallel push notification
              // path also resolves here, harmlessly — both call setFocus/fetchOne
              // idempotently.
              if (ev.approvalRequestId) {
                dispatch(setApprovalFocus(ev.approvalRequestId));
                dispatch(fetchApprovalOne(ev.approvalRequestId));
              }
              // Older server (no approvalRequestId): no-op fallback. The 5-min
              // server-side waitForApproval timeout will eventually resolve.
              break;
            case 'turn_model': {
              const turnModel = parseTurnModel(ev.turnModel);
              if (turnModel) dispatch(setTurnModel({ messageId: assistantId, turnModel }));
              break;
            }
            case 'model_refusal':
              // The menu marks these as "Suggested" (spec §9.1 "choose another").
              picker.setSuggested(
                Array.isArray(ev.alternatives) ? ev.alternatives.map((a) => a.offeringId) : [],
              );
              break;
            case 'error':
              failed = true;
              dispatch(failAssistantMessage({
                id: assistantId,
                // Every message with words is the server's reason; a bare code is not for people.
                error: /\s/.test(ev.message ?? '') ? ev.message : 'The answer stopped.',
                code: ev.code,
              }));
              break;
            case 'done':
              // streamChat calls onDone right after this event (and on a
              // socket close without one), so the turn-done work lives there
              // once — not here too (double alerts fetch per turn).
              break;
            case 'unknown':
              // warning, title_updated, tool_use_input, … — ignored.
              break;
          }
        },
        onError: (err) => {
          if (elsewhere()) return;
          streamHandleRef.current = null;
          // 409 while the previous turn settles (≤3s server-side). One quiet
          // retry instead of a red error for a race the server documents as
          // expected. Generation-guarded: a send or new chat in the meantime
          // cancels it rather than opening a competing stream for a stale prompt.
          if (!retry && isTurnSettlingError(err.message)) {
            const gen = turnGenRef.current;
            settleRetryTimerRef.current = setTimeout(() => {
              settleRetryTimerRef.current = null;
              if (gen !== turnGenRef.current || chat().sessionId !== sid) return;
              beginStream(sid, content, turn, { assistantId });
            }, SETTLE_RETRY_MS);
            return;
          }
          // The socket died but the turn may not have: the stored conversation
          // says whether the message arrived and what became of it.
          if (isStreamLostError(err)) {
            void reconcileFromServer(sid);
            return;
          }
          // Everything else is a refusal: nothing ran, and nothing was stored.
          const status = err instanceof StreamHttpError ? err.status : 0;
          const body = err instanceof StreamHttpError ? err.body : null;
          const modelFailure = classifySendFailure(status, body);
          if (modelFailure.kind === 'continuation') {
            // The switch cannot resume this chat: the continuation prompt asks
            // how to go on. Until it is answered the message stays as not sent
            // (or its failed answer keeps the retry), whatever happens to the prompt.
            const reason = 'The chosen model cannot continue this conversation.';
            if (turn.rerun) {
              dispatch(failAssistantMessage({
                id: assistantId, error: reason, code: turn.rerun.code, beforeRerun: turn.rerun.signature,
              }));
            } else {
              dispatch(messageNotSent({ id: userMessageId, reason }));
            }
            parkedRef.current = turn.rerun ? { answerId: assistantId } : { unsentId: userMessageId };
            picker.setContinuation({ required: modelFailure.required, pendingContent: content, sourceSessionId: sid });
            return;
          }
          const refusal = modelFailure.kind === 'model_unavailable'
            ? { kind: 'refused' as const, reason: modelFailure.message }
            : classifyRefusal(status, body);
          if (modelFailure.kind === 'model_unavailable') {
            // The chosen / stored model is no longer usable: refresh the menu
            // so the technician can pick another and send the message again.
            // When this turn carried the pick, drop the stored pref too: for a
            // partner-scope technician the pref is applied on each new chat's
            // FIRST message rather than on create, so a refusal here would
            // otherwise repeat on every new chat. A refusal of the chat's own
            // stamped model (no pick sent) says nothing about the pref.
            if (turn.model) void picker.forgetPref().then(() => picker.load({ sessionId: sid }));
            else void picker.load({ sessionId: sid });
          } else if (status === 0) {
            reportInternalError(err, 'ai-chat-send');
          }
          if (turn.rerun && refusal.kind === 'conversation_over') {
            dispatch(offerInNewChat({ userMessageId, reason: refusal.reason }));
          } else if (turn.rerun) {
            // The message is stored already; only its second run was refused.
            dispatch(failAssistantMessage({
              id: assistantId, error: refusal.reason, code: turn.rerun.code, beforeRerun: turn.rerun.signature,
            }));
          } else {
            dispatch(messageNotSent({
              id: userMessageId, reason: refusal.reason, needsNewChat: refusal.kind === 'conversation_over',
            }));
          }
          // Show the answer that is in the way; its end frees the conversation.
          if (refusal.kind === 'busy') {
            turnRef.current = newTurn(turn.rerun);
            turnRef.current.accepted = true;
            void reconcileFromServer(sid);
          }
        },
        onDone: (end) => {
          if (elsewhere()) return;
          streamHandleRef.current = null;
          // Fires exactly once per stream: after the `done` event, or on a
          // socket close without one. The turn may have resolved or
          // acknowledged alerts (#8890).
          refreshAlerts('turn_done');
          commitPick();
          // A 2xx answer means the message is stored, even without an event.
          context.accepted = true;
          dispatch(userMessageStored({ id: userMessageId }));
          if (!end.sawDone && !failed) {
            // Closed before the server said the turn was over: it may still run.
            void reconcileFromServer(sid);
            return;
          }
          dispatch(finishAssistantMessage({
            id: assistantId,
            stopped: end.stopped || context.stopRequested,
            failIfEmpty: { error: 'No reply. Tap to retry.' },
          }));
        },
      });
    },
    [cancelTurnWork, dispatch, reconcileFromServer, refreshAlerts, stopAnswer],
  );

  const handleSend = useCallback(
    async (text: string, opts: { sessionId?: string } = {}) => {
      // A second tap: the first one is on its way.
      if (isBusy()) return;
      // #5104: the composer keyboard otherwise stays up and covers the
      // streaming reply as it arrives.
      Keyboard.dismiss();
      // Abort any prior stream, catch-up poll or settle retry before starting
      // the next turn.
      cancelTurnWork();
      const gen = turnGenRef.current;

      const userMessageId = `m-${Date.now()}-u`;
      dispatch(addUserMessage({ id: userMessageId, content: text, sentAt: new Date().toISOString() }));
      // Length only — never the message body. See analytics.ts privacy notes.
      track('chat_message_sent', { length: text.length });

      // W05: the composer's pending choice rides on this message — or, for
      // the first message of a new chat, on the session create (web parity).
      const picker = pickerRef.current;
      let model = picker.pending();
      let sid = opts.sessionId ?? chat().sessionId;
      // The user moved on, here or from another screen; the message was set aside.
      const gone = () => gen !== turnGenRef.current || !chat().messages.some((m) => m.id === userMessageId);
      if (!sid) {
        const hadMenu = picker.hasMenu();
        try {
          dispatch(setStatus('creating-session'));
          const session = await createAiSession(model ? { model } : {});
          sid = session.id;
          if (gone()) return;
          dispatch(sessionCreated({ sessionId: sid, orgId: session.orgId }));
          track('chat_session_created');
        } catch (err) {
          // The user moved on (new chat, opened history) while the create was
          // in flight: nothing here is theirs any more, including the menu.
          if (gone()) return;
          // Same classification as a refused message: a model code (the
          // stored pick is not on this plan / region / role) shows the
          // server's reason and drops the pref, or every new chat would
          // re-apply it and fail. Anything else is internal (function name +
          // HTTP status) — report it and show a static string (issue #3141).
          const failure = err instanceof AiHttpError
            ? sessionCreateFailure(err.status, err.body)
            : sessionCreateFailure(0, null);
          if (!failure.modelRefused) reportInternalError(err, 'ai-session-create');
          dispatch(messageNotSent({ id: userMessageId, reason: failure.message }));
          if (failure.modelRefused) {
            void picker.forgetPref().then(() => picker.load({}));
          } else if (model) {
            // A refused pick (model gone since the menu loaded): re-read the menu.
            void picker.load({});
          }
          return;
        }
        if (model) {
          // The create carried the pick; it must not ride on the message too.
          picker.commit();
          model = undefined;
        }
        if (hadMenu) {
          void picker.load({ sessionId: sid });
        } else {
          // No menu before the session existed. The session's menu applies
          // the stored pick to this first turn, which starts a fresh
          // transcript, so a switch here never needs a continuation. Worth
          // waiting for only when the menu was missing for lack of org
          // context (a partner-scope token, 400); a registry outage or a bad
          // link must not hold the first reply for a fetch timeout.
          const menuLoad = picker.load({ sessionId: sid, applyPref: true });
          if (firstSendMenuWait(picker.lastLoadFailure()) === 'await') {
            await menuLoad;
          } else if (!(await withinCap(menuLoad, FIRST_SEND_MENU_CAP_MS)).done) {
            // Lost the race: this turn runs on the server default. Supersede
            // the pref load so the pref is not shown as this chat's pick.
            if (gone()) return;
            void picker.load({ sessionId: sid });
            beginStream(sid, text, { userMessageId });
            return;
          }
          if (gone()) return;
          model = picker.pending();
        }
      }

      beginStream(sid, text, { userMessageId, model });
    },
    [beginStream, cancelTurnWork, dispatch],
  );

  /** Run a message again that the server has already stored: no second copy, there or here. */
  const rerunStored = useCallback(
    (sid: string, question: { id: string; content: string }, rerun: NonNullable<TurnContext['rerun']>) => {
      cancelTurnWork();
      dispatch(turnRerun({ userMessageId: question.id }));
      beginStream(sid, question.content, { userMessageId: question.id, model: pickerRef.current.pending(), rerun });
    },
    [beginStream, cancelTurnWork, dispatch],
  );

  /** W05: continue the parked message in a new chat seeded with a summary. */
  const handleContinue = useCallback(async () => {
    const picker = pickerRef.current;
    const parked = picker.continuationRef.current;
    if (!parked) return;
    const step = continuationStep(parked, picker.selection());
    if (!step || continuingRef.current) return;
    if (retryingRef.current) {
      tell(STILL_CHECKING);
      return;
    }
    continuingRef.current = true;
    setContinuing(true);
    try {
      let newSessionId: string;
      if (step.kind === 'open') {
        // `/continue` already created the chat; only opening it failed.
        newSessionId = step.sessionId;
      } else {
        const res = await continueAiSession(parked.sourceSessionId, step.target);
        if (!res.ok) {
          // A 4xx carries a user-facing reason (budget, a reply still running);
          // anything else is internal. The prompt stays open to retry.
          if (res.status < 400 || res.status >= 500) {
            reportInternalError(new Error(`continue failed: ${res.status} ${res.error}`), 'ai-session-continue');
          }
          dispatch(setError(res.status >= 400 && res.status < 500 ? res.error : CONTINUATION_FAILED));
          return;
        }
        newSessionId = res.sessionId;
        // Remember the new chat: a retry after a failed open must open it,
        // not create another linked chat (and bill another summary).
        picker.setContinuation({ ...parked, createdSessionId: newSessionId });
        // The pick was spent creating the new chat; it must not ride on it again.
        picker.clearSelection();
      }
      cancelTurnWork();
      try {
        const { session, messages: rows, lastTurnModel } = await getAiSessionMessages(newSessionId);
        dispatch(loadHistory({
          sessionId: newSessionId,
          messages: historyToMessages(rows, lastTurnModel),
          orgId: session?.orgId,
        }));
      } catch (err) {
        // Send only into the chat we actually opened. The parked message stays
        // (the prompt is still bound to the old chat on screen).
        reportInternalError(err, 'ai-session-continue-open');
        dispatch(setError(CONTINUATION_OPEN_FAILED));
        return;
      }
      picker.setContinuation(null);
      if (parkedRef.current?.unsentId) dispatch(unsentRemoved({ id: parkedRef.current.unsentId }));
      parkedRef.current = null;
      void picker.load({ sessionId: newSessionId });
      await handleSend(parked.pendingContent, { sessionId: newSessionId });
    } finally {
      continuingRef.current = false;
      setContinuing(false);
    }
  }, [cancelTurnWork, dispatch, handleSend, tell]);

  /** This message goes its way without the continuation prompt: a later answer there must not send it again. */
  const settleParked = useCallback((id: string) => {
    const parked = parkedRef.current;
    if (!parked || (parked.unsentId !== id && parked.answerId !== id)) return;
    parkedRef.current = null;
    pickerRef.current.setContinuation(null);
  }, []);

  const handleNewChat = useCallback(() => {
    cancelTurnWork();
    dispatch(resetChat());
    pickerRef.current.reset();
    void pickerRef.current.load({});
  }, [cancelTurnWork, dispatch]);

  /**
   * "Tap to retry" on a failed answer. The stored conversation is read first:
   * an answer that was finished without the phone is shown, not asked for again.
   */
  const handleRetry = useCallback(
    async (messageId: string) => {
      if (isBusy()) {
        tell(ANSWER_RUNNING);
        return;
      }
      if (continuingRef.current) {
        tell(CHAT_OPENING);
        return;
      }
      const sid = chat().sessionId;
      const question = questionOf(chat().messages, messageId);
      const answer = chat().messages.find((m) => m.id === messageId);
      if (retryingRef.current || !sid || !question || answer?.role !== 'assistant') return;
      const { failureCode: code, beforeRerun } = answer;
      const gen = turnGenRef.current;
      retryingRef.current = true;
      try {
        const { session, messages: rows, lastTurnModel } = await getAiSessionMessages(sid);
        if (gen !== turnGenRef.current || chat().sessionId !== sid || isBusy()) return;
        const server = historyToMessages(rows, lastTurnModel);
        const step = retryStep({ local: chat().messages, server, userMessageId: question.id, code, beforeRerun });
        settleParked(messageId);
        if (step === 'show') {
          followTranscript(sid, server, session?.orgId);
        } else if (step === 'resend') {
          // The new copy carries the retry from here on: a second tap must not send a third.
          dispatch(turnRerun({ userMessageId: question.id }));
          void handleSend(question.content);
        } else {
          rerunStored(sid, question, { signature: transcriptSignature(server), code });
        }
      } catch (err) {
        if (gen !== turnGenRef.current) return;
        reportInternalError(err, 'ai-chat-retry');
        tell('Could not reach the server. Try again.');
      } finally {
        retryingRef.current = false;
      }
    },
    [dispatch, followTranscript, handleSend, rerunStored, settleParked, tell],
  );

  /** Retry on a message that did not go out: this message, once. */
  const handleRetryUnsent = useCallback(
    async (id: string) => {
      if (isBusy()) {
        tell(ANSWER_RUNNING);
        return;
      }
      if (continuingRef.current) {
        tell(CHAT_OPENING);
        return;
      }
      const message = chat().unsent.find((m) => m.id === id);
      if (retryingRef.current || !message || message.state === 'checking') return;
      const gen = turnGenRef.current;
      retryingRef.current = true;
      try {
        const sid = message.sessionId;
        if (message.verify && sid) {
          dispatch(unsentChanged({ id, state: 'checking', reason: null }));
          const { session, messages: rows, lastTurnModel } = await getAiSessionMessages(sid);
          if (gen !== turnGenRef.current || chat().sessionId !== sid || isBusy()) {
            dispatch(unsentChanged({ id, state: message.state, reason: message.reason }));
            return;
          }
          const server = historyToMessages(rows, lastTurnModel);
          if (matchStored(chat().messages, waitingMessages(chat(), sid), server).has(id)) {
            // It had arrived after all: show it, and what was answered.
            settleParked(id);
            followTranscript(sid, server, session?.orgId);
            return;
          }
        }
        settleParked(id);
        dispatch(unsentRemoved({ id }));
        // Its neighbours from the ended conversation come along, each with its own retry.
        if (message.needsNewChat) handleNewChat();
        void handleSend(message.content);
      } catch (err) {
        reportInternalError(err, 'ai-chat-retry');
        dispatch(unsentChanged({ id, state: 'unknown', reason: 'The server cannot be reached.' }));
      } finally {
        retryingRef.current = false;
      }
    },
    [dispatch, followTranscript, handleNewChat, handleSend, settleParked, tell],
  );

  /** W05: drop the pick and send the parked message on the current model. */
  const handleKeepModel = useCallback(() => {
    if (isBusy()) {
      tell(ANSWER_RUNNING);
      return;
    }
    const picker = pickerRef.current;
    const parked = picker.continuationRef.current;
    if (!parked || continuingRef.current) return;
    picker.clearSelection();
    picker.setContinuation(null);
    const { unsentId, answerId } = parkedRef.current ?? {};
    parkedRef.current = null;
    if (answerId) void handleRetry(answerId);
    else if (unsentId) void handleRetryUnsent(unsentId);
  }, [handleRetry, handleRetryUnsent, tell]);

  const handleChip = useCallback((text: string) => {
    setDraft(text);
    // The composer lifts the draft into its input; the user taps send.
    // We do not auto-send, so the user retains control.
  }, []);

  const handleOpenHistory = useCallback(() => {
    setHistoryOpen(true);
  }, []);

  const handleSelectSession = useCallback(
    async (sid: string) => {
      setHistoryOpen(false);
      // The chat on screen goes on until the other one is here: a failed or
      // superseded load leaves it untouched, its answer included.
      const run = ++openRunRef.current;
      try {
        const { session, messages: rows, lastTurnModel } = await getAiSessionMessages(sid);
        if (run !== openRunRef.current) return;
        cancelTurnWork();
        const messages = historyToMessages(rows, lastTurnModel);
        dispatch(loadHistory({ sessionId: sid, messages, orgId: session?.orgId }));
        // A continuation parked for another chat never follows us here, and a
        // pick made there must not ride on this one.
        const picker = pickerRef.current;
        if (picker.continuationRef.current?.sourceSessionId !== sid) picker.setContinuation(null);
        picker.clearSelection();
        picker.setSuggested([]);
        void picker.load({ sessionId: sid });
      } catch (err) {
        // The raw message is internal (function name + HTTP status) — report it
        // to Sentry and show the user a static string instead (issue #3115).
        Sentry.captureException(err, { tags: { area: 'ai-sessions-history' } });
        if (run !== openRunRef.current) return;
        tell('Could not load that conversation.');
      }
    },
    [cancelTurnWork, dispatch, tell],
  );

  /**
   * Approve or reject the plan the server is blocked on. Resolves to an
   * inline error for the card, or null. A 400/404/409 means the server no
   * longer holds the plan open, so the card settles instead of nagging.
   */
  const handlePlanDecide = useCallback(
    async (messageId: string, approved: boolean): Promise<string | null> => {
      const sid = sessionIdRef.current;
      if (!sid) return 'This conversation is no longer open.';
      const res = await decideAiPlan(sid, approved);
      if (res.ok) {
        dispatch(planDecision({ messageId, decision: approved ? 'approved' : 'rejected' }));
        return null;
      }
      const failure = planDecisionFailure(res.status, res.error);
      if (failure === 'policy') return PLAN_POLICY_REFUSED_MESSAGE;
      if (failure === 'gone') {
        dispatch(planNoLongerPending({ messageId }));
        return null;
      }
      reportInternalError(new Error(`approve-plan failed: ${res.status} ${res.error}`), 'ai-plan-decide');
      return approved ? 'Could not approve the plan. Try again.' : 'Could not reject the plan. Try again.';
    },
    [dispatch],
  );

  /** Stop a running plan; plan_complete(aborted) then settles the card. */
  const handlePlanStop = useCallback(async (_messageId: string): Promise<string | null> => {
    const sid = sessionIdRef.current;
    if (!sid) return 'This conversation is no longer open.';
    const res = await abortAiPlan(sid);
    if (res.ok) return null;
    if (planDecisionFailure(res.status) === 'gone') return 'This plan has already finished.';
    reportInternalError(new Error(`abort-plan failed: ${res.status} ${res.error}`), 'ai-plan-abort');
    return 'Could not stop the plan. Try again.';
  }, []);

  // A failure is read out: it can appear below the part of the screen that has focus.
  const announcedRef = useRef({ error, unsent });
  useEffect(() => {
    const text = failureToAnnounce(announcedRef.current, { error, unsent });
    announcedRef.current = { error, unsent };
    if (text) AccessibilityInfo.announceForAccessibility(text);
  }, [error, unsent]);

  const isCold = messages.length === 0 && unsent.length === 0 && status !== 'creating-session';
  // Bound to the chat it came from: another chat never sees, or sends, it.
  const parkedContinuation =
    picker.continuation && picker.continuation.sourceSessionId === sessionId ? picker.continuation : null;

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg0, paddingTop: insets.top }}>
      <View onLayout={(e) => setHeaderHeight(e.nativeEvent.layout.height)}>
        <ChatHeader
          userName={userName}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenHistory={handleOpenHistory}
          onNewChat={handleNewChat}
        />
      </View>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        // The KAV sits below the safe-area inset AND the header; offsetting by
        // the inset alone over-pads by the header height and pushes the cold
        // strip up over the avatar (#8889).
        keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + headerHeight : 0}
        style={{ flex: 1 }}
      >
        {isCold ? (
          // ScrollView, not a bare flex-end View: when the keyboard leaves less
          // room than the content needs, a View overflows upward over the
          // header; this scrolls instead, and flexGrow keeps it bottom-anchored.
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ flexGrow: 1, justifyContent: 'flex-end' }}
            keyboardShouldPersistTaps="handled"
          >
            <HomeFleetStrip />
            <ColdOpenChips onPick={handleChip} />
          </ScrollView>
        ) : (
          <ConversationList
            messages={messages}
            inFlightTool={inFlightTool}
            onRetry={handleRetry}
            onPlanDecide={handlePlanDecide}
            onPlanStop={handlePlanStop}
          />
        )}

        <UnsentMessages messages={unsent} onRetry={handleRetryUnsent} />

        {error && !streamingMessageId ? (
          <View style={{ paddingHorizontal: spacing[6], paddingBottom: spacing[3] }}>
            <Text style={[type.meta, { color: theme.deny }]}>
              {error}
            </Text>
          </View>
        ) : null}

        {/*
          No bottom safe-area padding here: the bottom-tab navigator
          already renders above the home-indicator inset. Adding our own
          padding double-counts and leaves a visible gap between the
          composer and the tab bar.
        */}
        {parkedContinuation ? (
          <ContinuationPrompt
            required={parkedContinuation.required}
            busy={continuing}
            canContinue={continuationStep(parkedContinuation, picker.state.selection) !== null}
            onContinue={() => void handleContinue()}
            onKeep={handleKeepModel}
          />
        ) : null}

        <ModelPicker picker={picker} disabled={status === 'streaming' || status === 'creating-session'} />

        <Composer
          onSend={(text) => {
            // An answer began between the last drawing and this tap: the text stays in the box.
            if (isBusy()) return false;
            void handleSend(text);
          }}
          onStop={status === 'streaming' ? handleStop : undefined}
          stopping={stopping}
          disabled={status === 'creating-session'}
          draft={draft}
          onDraftConsumed={() => setDraft(undefined)}
          // Overrides Composer's own default ("Ask Breeze.") — a placeholder
          // ending in a period reads as a completed sentence rather than an
          // invitation to type (#5105).
          placeholder="Ask Breeze AI"
        />
      </KeyboardAvoidingView>

      <SessionsSheet
        visible={historyOpen}
        onCancel={() => setHistoryOpen(false)}
        onSelect={handleSelectSession}
      />

      <SettingsSheet
        visible={settingsOpen}
        onCancel={() => setSettingsOpen(false)}
      />
    </View>
  );
}

