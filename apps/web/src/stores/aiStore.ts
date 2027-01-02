import { create } from 'zustand';
import { claimDock, registerDockTool, releaseDock } from './dockStore';
import { persist } from 'zustand/middleware';
import type { AiAttachState, AiPageContext, AiStreamEvent, AiApprovalMode, AiTopologyProgressPhase, TopologyAiSelection, AiContinuationRequired, AiModelChoice, AiTurnModel, WispFirstLookState, AssessmentAutonomyLevel } from '@breeze/shared';
import { fetchWithAuth } from './auth';
import { registerLogoutHook } from './logoutHooks';
import { noSessionOrgId, useAiModelPickerStore } from './aiModelPickerStore';
import { pageContextAnchorsOrg, wispPageHoldsChat, wispPaneHandedOff } from './aiPageContext';
import { classifySendRefusal } from './aiSendRefusal';
import { isChatSessionType, openAiSession } from './aiSessionOpen';
import { attachAiSession, attachBackoffMs, shouldReattach, trackAttach, type AttachOutcome } from './aiSessionAttach';
import { extractApiError } from '@/lib/apiError';
import { classifyHttpFailure, isRetryableAiError, retryModeFor, type AiErrorCode, type AiRetryMode, type AiRetryTarget } from '@/lib/aiErrors';
import { i18n } from '@/lib/i18n';
import {
  closeAiNotification,
  noteAiStreamFailure,
  noteAiTurnEvent,
  resetAiTurnNotify,
  type AiNotifyContext,
  type AiNotifySurface,
} from '@/lib/aiNotifications';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { WISP_GRANT_UNUSABLE, isResumableWispSession, wispSessionOrgId } from '@/lib/wispSession';
import { showToast } from '@/components/shared/Toast';
import { activeThreadFor, type WispTalkTarget } from '@/lib/wispTalk';
import { WispTalkError } from '@/lib/wispTalkError';
import { addWispLink } from '@/lib/wispLinksApi';
import {
  attachAnchorMissing,
  processStreamEvent,
  mapMessagesFromApi,
  type AiMessage,
  type PendingApproval,
  type PendingPlan,
  type ActivePlan,
  type ChatRunState,
} from './processStreamEvent';
import { randomUuid } from '@/lib/randomUuid';
import { restoredDraft } from './restoredDraft';
import { decideChatPlan, decideChatToolExecution } from '@/lib/chatToolApproval';

interface M365Connection {
  id: string;
  customerLabel: string;
  customerDisplayName: string;
}

export type WispGrantStatus = 'active' | 'paused' | 'revoked' | 'expired';

/**
 * Wisp mode (W04, spec §5/§6): the delegation grant this chat runs under and
 * the durable thread for that grant. Null = ordinary chat. The server is the
 * authority (every session created while this is set carries `wispGrantId`
 * and is ceiling-gated per tool call); this is the panel's mirror of it.
 * `focus*` is the customer the thread is working on (w00 A24).
 */
export type WispState = {
  grantId: string;
  threadId: string;
  /** The grant's org; null for a partner-wide ("All organizations") grant. */
  scopeOrgId: string | null;
  focusOrgId: string | null;
  focusOrgName: string | null;
  status: WispGrantStatus;
  expiresAt: string;
  summary: string;
  budgetCentsPerDay: number;
  floorTickMinutes: number;
  /** Live reach exceeds the grant's snapshot (W02 `wideningAvailable`, spec §4.4). */
  wideningAvailable: boolean;
  /**
   * Why a paused grant is paused (W02 A29: `'user_paused'` is the only reason
   * the user may resume). `undefined` = not known yet (the thread payload
   * does not carry it); `null` = not paused.
   */
  pausedReason?: string | null;
  /** #11145: how the grant's first look stands, for the surfaces with no timeline. `undefined` = not known. */
  firstLookState?: WispFirstLookState;
  /** W05 spend meter (w00 A32): cents charged today under the grant, and when the UTC day resets. */
  spentTodayCents?: number;
  budgetResetsAt?: string;
  /** #10414: the day's spend split into background work and chat (whole cents; they sum to `spentTodayCents`). Absent from an older server. */
  backgroundCents?: number;
  chatCents?: number;
  /** #10973: the grant's unattended-reads switch is effective (the server's pinned AND live answer). */
  unattendedReads?: boolean;
  /**
   * The second consent on that switch, the named event logs. `undefined` = the
   * server does not say (an older one), which is not the same as unconfirmed.
   */
  unattendedEventLogs?: boolean;
  /** #10390: a closed session's summary is also written by the model, charged to the daily budget. */
  summaryRefine?: boolean;
  /**
   * #12956: the grant's live assessment autonomy level (how far Wisp may act on
   * what its background checks find). `undefined` = not read yet; the settings
   * control then shows Ask first, the level every grant starts at.
   */
  assessmentAutonomy?: AssessmentAutonomyLevel;
  /**
   * W03b: the levels the server lets this grant's owner choose now (the grant's
   * `assessmentAutonomySelectable`). `undefined` = an older API that sends none:
   * the levels that need no step-up. Never read as permission for `full_auto`.
   */
  assessmentAutonomySelectable?: AssessmentAutonomyLevel[];
  /**
   * #11672: the thread's last session as of the thread read. A hint for
   * `enterWispMode`, which resumes it only after checking it is still live
   * under this grant; `undefined`/null = start a session.
   */
  lastSessionId?: string | null;
} | null;

/** The side panel's two tabs: a direct Breeze AI session, or Wisp. */
export type AiPanelTab = 'session' | 'wisp';

export type WispTalkFocusRequest = {
  target: WispTalkTarget;
  from: string;
  to: string;
  resolve: (accepted: boolean) => void;
};

let wispTalkSequence = 0;

/** What the last talk flow put in the composer, to tell it from text the user typed. */
let lastTalkPrefill: string | null = null;

/**
 * The composer text after a talk flow. Anything the user typed stays; an
 * earlier prefill nobody touched gives way to the new one, or a second
 * "Talk to Wisp" / "Discuss" would pin its record and leave the old draft.
 */
function talkPrefill(current: string, target: WispTalkTarget): string {
  if (current && current !== lastTalkPrefill) return current;
  lastTalkPrefill = target.draft || i18n.t('ai:wisp.talk.draft', { label: target.label, defaultValue: 'About {{label}}: ' });
  return lastTalkPrefill;
}

interface AiState {
  isOpen: boolean;
  sessionId: string | null;
  /**
   * Org the current session is anchored to, as reported by the API (#5684).
   * Null when unknown — a session restored from localStorage only carries its
   * id until `loadSession` resolves the rest.
   */
  sessionOrgId: string | null;
  /**
   * Session whose `messages` in memory are already authoritative — created
   * here, or loaded/switched to from the API. The sidebar's restore effect
   * skips it, so it never re-fetches a session this tab just created and is
   * streaming into (that fetch replaced the optimistic first message, #6933).
   * Not persisted: after a page reload only the id survives, and it restores.
   */
  hydratedSessionId: string | null;
  messages: AiMessage[];
  /** Analysis runs launched from this conversation, keyed by run id (W05). */
  chatRuns: Record<string, ChatRunState>;
  isStreaming: boolean;
  isLoading: boolean;
  error: string | null;
  /**
   * Machine refusal code of the last failed session create / message send
   * (e.g. `investigation_scope_changed`, `topology_ai_disabled`), so a surface
   * can choose honest copy without parsing `error`. Null on success.
   */
  errorCode: string | null;
  /** #9428: secondary banner line of the last failed turn (a timeout's gateway reason). */
  errorDetail: string | null;
  /**
   * #9428: the failed turn "Try again" re-sends (retryable failures only;
   * never a topology turn). Describes the banner only while its `error` still
   * matches `error` (lib/aiErrors activeRetryTarget). Not persisted.
   */
  retryTarget: AiRetryTarget | null;
  /** HTTP status of a failed session create, including auth redirects. */
  errorStatus: number | null;
  /**
   * Topology M4 (#6000): the site the CURRENT session is pinned to when it is
   * an "Explain this" investigation (server-owned pin, echoed here for the
   * stream filter and the Explain panel). Null for every other session.
   */
  topologySiteId: string | null;
  /** The investigation's stored selection (IDs only); null when unknown. */
  topologySelection: TopologyAiSelection | null;
  /** Fixed progress phase of the running topology turn; null when none. */
  topologyPhase: AiTopologyProgressPhase | null;
  /** Accepted run of an approved diagnostic proposal in this session's latest turn. */
  topologyRunId: string | null;
  pageContext: AiPageContext | null;
  pendingApproval: PendingApproval | null;
  pendingPlan: PendingPlan | null;
  activePlan: ActivePlan | null;
  approvalMode: AiApprovalMode;
  isPaused: boolean;
  sessions: Array<{ id: string; title: string | null; status: string; createdAt: string }>;
  showHistory: boolean;
  isInterrupting: boolean;
  isFlagged: boolean;
  flagReason: string | null;
  /**
   * #4342 W4: set when transcript retention emptied the loaded session. Only
   * `switchSession` can open one (History, the AI-origin chip): `loadSession`
   * and `adoptSession` refuse non-active sessions, and a stub is never active.
   */
  transcriptPurgedAt: string | null;
  // M365 customer binding (Delegant helpdesk tools)
  m365Connections: M365Connection[];
  selectedM365ConnectionId: string | null;
  boundM365ConnectionId: string | null;
  /** W05: the model is thinking (budget/adaptive thinking indicator). */
  thinking: boolean;
  /** W05: what actually ran the last turn (provenance badge). */
  turnModel: AiTurnModel | null;
  /** W05: offering ids suggested after a model refusal. */
  refusalAlternatives: string[];
  /**
   * #9427: attached to a running turn whose reply so far could not be replayed
   * (`attach_state.partial`); the full reply appears when it finishes.
   */
  joinedMidResponse: boolean;
  /**
   * #9427: the side-panel composer's text, held here (not persisted) so a
   * refused send can put its text back and a move can carry a draft.
   */
  composerDraft: string;
  /** An explicit header action asks the mounted sidebar composer for focus. */
  composerFocusRequest: number;
  /**
   * The Wisp thread whose live composer the page shows (the Wisp home, a
   * thread page), or null; set by that composer's column while it is on
   * screen. While the chat is on that thread the page is the conversation:
   * `toggle` and `open` (the AI shortcut, header button, command palette)
   * focus the page's composer instead of opening the pane, a claim closes a
   * pane open on that thread, and a pane still open hands off. Not persisted.
   */
  wispPageThreadId: string | null;
  /** Asks the page's Wisp composer for focus (the composerFocusRequest pattern). */
  wispPageComposerFocusRequest: number;
  /** Transient inline confirmation, owned by the invoking header button. */
  wispTalkFocusRequest: WispTalkFocusRequest | null;
  /** Wisp mode (W04); null = ordinary chat. Not persisted. */
  wisp: WispState;
  /**
   * The side panel tab the user last picked: `session` is Breeze AI, a direct
   * session in which they work on the record themselves and approve each
   * step; `wisp` is the standing assistant, which hands longer jobs to
   * specialists. Only a tab click changes it. The tab on screen follows the
   * bound session (`wisp`), so "Talk to Wisp" shows Wisp without changing
   * this; `open`/`toggle` and a reload come back to it. Persisted.
   */
  panelTab: AiPanelTab;
  /**
   * The Breeze AI tab's conversation: the last direct session the pane held,
   * kept while the store is bound to a Wisp thread (the Wisp tab, "Talk to
   * Wisp", a Wisp page, a Wisp session from History) so going back resumes
   * it. Null = that tab is empty. Maintained by a store subscription, never
   * by the code that binds Wisp. Persisted.
   */
  plainTabSessionId: string | null;
  /**
   * The grant the loaded session runs under, as the server reported it when
   * the session was created or loaded; null = a direct session. Known at once,
   * where `wisp` (the header's grant state) can arrive a read later. Meaningful
   * only while `hydratedSessionId === sessionId`.
   */
  sessionWispGrantId: string | null;
  /**
   * The Wisp session the panel last left without closing. A grant read from
   * before that session existed carries no `lastSessionId`; this keeps the
   * Wisp tab on the thread's one conversation (#11672). Not persisted.
   */
  wispTabResume: { grantId: string; sessionId: string } | null;

  // Actions
  talkToWispAbout: (target: WispTalkTarget) => Promise<'opened' | 'declined_focus' | 'no_grant' | 'superseded' | 'failed'>;
  openPlainChatAbout: (target: WispTalkTarget) => Promise<'opened' | 'superseded'>;
  resolveWispTalkFocus: (accepted: boolean) => void;
  /** Open or close the pane; on a page whose composer holds the chat's Wisp thread, focus that composer instead. */
  toggle: () => void;
  /**
   * Open the pane on the conversation the store is bound to (a session a
   * caller just loaded, a talk flow); on a page whose composer holds the
   * chat's Wisp thread, focus that composer instead.
   */
  open: () => void;
  /**
   * Open the pane as the header button and shortcut do (`toggle`): on the tab
   * the user picked. On the Breeze AI tab, a Wisp thread a Wisp page or "Talk
   * to Wisp" left bound is swapped for the tab's own conversation first.
   * Resolves once that swap has settled and a conversation kept from an
   * earlier page load has been read.
   */
  openOnPickedTab: () => Promise<void>;
  /**
   * `openOnPickedTab`, then send `prompt` there (a quick action on a page).
   * When it cannot be sent now (a reply is running, the conversation could not
   * be read) it waits in the composer instead of being lost.
   */
  askOnPickedTab: (prompt: string) => Promise<void>;
  close: () => void;
  setWispPageThreadId: (threadId: string | null) => void;
  /** Close the pane and focus the page's Wisp composer. */
  focusWispPageComposer: () => void;
  setPageContext: (ctx: AiPageContext | null) => void;
  /**
   * `pageContext` overrides the store's current page context for THIS session
   * (topology "Explain this", M4 #6000). A topology context is sent alone: the
   * server pins the session to its site and refuses a device or M365 binding.
   */
  createSession: (opts?: { deviceId?: string; pageContext?: AiPageContext; model?: AiModelChoice; wispGrantId?: string; orgId?: string }) => Promise<void>;
  /**
   * Turn Wisp mode on for a granted thread: continue the thread's live session
   * (`w.lastSessionId`, when still active under the grant), else open a fresh
   * one (#11672). Resolves false when a newer create/load/switch took the
   * store over meanwhile (the caller must not act on the store as its own).
   */
  enterWispMode: (w: NonNullable<WispState>, alsoResume?: string) => Promise<boolean>;
  /** Change the thread's customer focus (PATCH /wisp/thread/:id/focus); the next turn runs in a new session anchored to it. */
  setWispFocus: (orgId: string | null, orgName: string | null, opts?: { throwOnError: boolean }) => Promise<'focused' | 'superseded' | 'failed'>;
  /** Merge server-confirmed grant fields (refresh / settings) into the Wisp state. */
  updateWisp: (patch: Partial<NonNullable<WispState>>) => void;
  /** Close the current session and leave Wisp mode. */
  exitWispMode: () => Promise<void>;
  /**
   * Pick a side panel tab. Neither conversation is closed: `wisp` (with the
   * active grant) continues the thread's live session, `session` goes back to
   * the Breeze AI tab's own conversation, or an empty one.
   */
  selectPanelTab: (tab: AiPanelTab, grant?: NonNullable<WispState>) => Promise<void>;
  startDeviceTask: (deviceId: string, ctx: AiPageContext, initialMessage?: string) => Promise<void>;
  loadSession: (sessionId: string) => Promise<void>;
  loadSessions: () => Promise<void>;
  /**
   * `retry` (#9428): re-send the failed turn's message, whose bubble is already
   * on screen and whose row the server already stored — no second bubble, and
   * the POST carries `retry: true` so the server reuses that row.
   */
  sendMessage: (content: string, opts?: { retry?: boolean }) => Promise<void>;
  /** #9428: "Try again" — re-send the failed turn in `retryTarget`, if it still applies. */
  retryLastTurn: () => Promise<void>;
  approveExecution: (executionId: string, approved: boolean) => Promise<void>;
  /**
   * An inline intent decide (Touch ID self-approve) already POSTed to the
   * approvals decide API and the SSE stream carries the actual outcome —
   * this only drops the now-stale card. Never call it as a substitute for
   * approveExecution: it talks to no endpoint.
   */
  clearPendingApproval: () => void;
  /**
   * #9431: the window came back (focus / visible) with an undecided approval
   * card up and no live stream to deliver `approval_resolved` — re-attach so
   * the server's pending cards replace it. A no-op otherwise.
   */
  recheckPendingApproval: () => void;
  approvePlan: (approved: boolean) => Promise<void>;
  abortPlan: () => Promise<void>;
  pauseAi: (paused: boolean) => Promise<void>;
  closeSession: () => Promise<void>;
  clearError: () => void;
  toggleHistory: () => void;
  interruptResponse: () => Promise<void>;
  switchSession: (sessionId: string) => Promise<void>;
  flagSession: (reason?: string) => Promise<void>;
  unflagSession: () => Promise<void>;
  loadM365Connections: () => Promise<void>;
  setSelectedM365Connection: (connectionId: string | null) => void;
  setComposerDraft: (text: string) => void;
  /**
   * #9427: attach to the bound session's current turn (GET …/stream) and apply
   * it until the turn ends, re-attaching per shouldReattach. Takes a new stream
   * token, so the next send, rebind, release or attach supersedes it. Never
   * rejects. Exported on the state for tests; the store calls it itself.
   */
  attachCurrent: (opts?: { afterClosedOr409?: boolean }) => Promise<void>;
  /**
   * #9427: let go of `sessionId` locally (it moved elsewhere). No request at
   * all — never DELETEs (D3). Cancels the held send reader and the attach
   * synchronously. A no-op unless `sessionId` is the bound session.
   */
  releaseSession: (sessionId: string) => void;
  /**
   * #9427: bind `sessionId` as an explicit pick (switchSession semantics: no
   * org-mismatch drop, chat types only), open the panel and attach. Resolves
   * once the attach is ready (snapshot applied), never after the turn. An abort
   * of `signal` before the bind commits → 'aborted' with nothing changed.
   */
  adoptSession: (
    sessionId: string,
    opts?: { draft?: string; signal?: AbortSignal },
  ) => Promise<'ok' | 'not_found' | 'closed' | 'error' | 'aborted'>;
}

/**
 * True when an open session belongs to a different org than the record or device page the
 * chat is now sitting on (#5684).
 *
 * Both sides must be known: a page context with no `orgId` (an older
 * caller) and a session with no recorded org both mean "cannot tell", and the
 * session is left alone rather than dropped on a guess.
 */
function pageContextOrgMismatch(
  ctx: AiPageContext | null,
  sessionOrgId: string | null,
): boolean {
  return (
    !!ctx && 'orgId' in ctx && typeof ctx.orgId === 'string' && !!ctx.orgId && !!sessionOrgId && ctx.orgId !== sessionOrgId
  );
}

/**
 * Session-scoped state to wipe when the chat rebinds to another tenant — the
 * next message then creates a session anchored to the device's org (#5593).
 */
const CLEARED_SESSION = {
  sessionId: null,
  sessionOrgId: null,
  topologySiteId: null,
  topologySelection: null,
  topologyPhase: null,
  topologyRunId: null,
  hydratedSessionId: null,
  sessionWispGrantId: null as string | null,
  messages: [] as AiMessage[],
  isFlagged: false,
  flagReason: null,
  transcriptPurgedAt: null,
  boundM365ConnectionId: null,
  pendingApproval: null,
  pendingPlan: null,
  activePlan: null,
  // A response still streaming for the old tenant is abandoned by the ownership
  // check in `sendMessage`; without clearing these the indicator would spin and
  // `sendMessage`'s `isStreaming` guard would silently refuse the next message.
  isStreaming: false,
  isInterrupting: false,
  isPaused: false,
  thinking: false,
  turnModel: null as AiTurnModel | null,
  refusalAlternatives: [] as string[],
  joinedMidResponse: false,
  retryTarget: null as AiRetryTarget | null,
  errorDetail: null as string | null,
} as const;

/** #9427: turn state that belongs to the chat being switched away from. */
const SWITCHED_TURN_STATE = {
  isStreaming: false,
  joinedMidResponse: false,
  pendingApproval: null,
  pendingPlan: null,
  activePlan: null,
} as const;

/**
 * Wisp mode survives loading a session only when that session runs under the
 * same grant. A session the API reports without `wispGrantId` (a plain chat,
 * or an API that predates W04) drops the Wisp header rather than showing a
 * ceiling the server is not applying.
 */
/**
 * W05 (#10136, spec §7): only an active grant gives the panel the Wisp voice.
 * A paused grant (A29 — the user's "not now") or an ended one (revoked,
 * expired) leaves it Breeze AI. The server's status is the authority, expiry
 * included (`GET /wisp/thread` answers only grants live by its own clock), so
 * no client clock is consulted here.
 */
export function isActiveGrant(w: WispState): boolean {
  return w?.status === 'active';
}

/** The grant a session read from the API runs under; null = a direct session. */
function grantIdOf(session: Record<string, unknown> | undefined): string | null {
  return typeof session?.wispGrantId === 'string' ? session.wispGrantId : null;
}

function wispForLoadedSession(wisp: WispState, session: Record<string, unknown> | undefined): WispState {
  if (!wisp) return null;
  return session?.wispGrantId === wisp.grantId ? wisp : null;
}

/**
 * A loaded session that runs under a grant the panel is not showing (a page
 * reload — `wisp` is not persisted — or a pick from history) gets its Wisp
 * state back from that grant's thread, so the header (scope, focus, revoke)
 * matches the ceiling the server is enforcing. A grant that is no longer live
 * for the session's scope stays headerless: its tool calls are refused anyway.
 */
async function rehydrateWispForSession(sessionId: string, session: Record<string, unknown> | undefined): Promise<void> {
  const grantId = typeof session?.wispGrantId === 'string' ? session.wispGrantId : null;
  if (!grantId || useAiStore.getState().wisp?.grantId === grantId) return;
  const orgId = typeof session?.orgId === 'string' ? session.orgId : null;
  try {
    // Lazy: the step-up/WebAuthn graph stays out of every page's chat bundle.
    const { fetchWispThread, isNoActiveGrant } = await import('@/lib/wispGrant');
    // An org grant is keyed by the session's org; a partner-wide one by none.
    for (const scope of orgId ? [orgId, null] : [null]) {
      const state = await fetchWispThread(scope).catch((err: unknown) => {
        // "No grant for this scope" is the expected miss; anything else leaves
        // the header off over a session the server still runs under a grant.
        if (!isNoActiveGrant(err)) console.warn('[AiStore] Could not read the Wisp thread to restore the session header:', { sessionId, grantId, scope, err });
        return null;
      });
      if (state?.grantId === grantId && isActiveGrant(state)) {
        if (useAiStore.getState().sessionId === sessionId) useAiStore.setState({ wisp: state });
        return;
      }
    }
  } catch (err) {
    console.warn('[AiStore] Could not restore Wisp mode for the session:', err);
  }
}


/** A cleared session has no stamped model: drop the picker, then reload the default menu. */
function resetModelPicker(): void {
  const picker = useAiModelPickerStore.getState();
  picker.reset();
  const pageContext = useAiStore.getState().pageContext;
  void readSelectedOrgId()
    .catch(() => null)
    .then((selectedOrgId) => picker.load({ orgId: noSessionOrgId(pageContext, selectedOrgId) }));
}

/**
 * The org selected in the header, or null for none (All organizations).
 * orgStore is read lazily so this store does not pull
 * the org/auth graph in at import time.
 */
async function readSelectedOrgId(): Promise<string | null> {
  const { useOrgStore } = await import('./orgStore');
  return useOrgStore.getState().currentOrgId ?? null;
}

/**
 * The chat on screen just became `sessionId` (reload, History pick,
 * continuation): dismiss a continuation parked
 * for another chat, and reload that chat's menu. `load` bumps its request token,
 * so a still-in-flight load for the old chat can no longer overwrite this one
 * (#7769).
 */
function adoptSessionModelPicker(sessionId: string): void {
  const picker = useAiModelPickerStore.getState();
  const parked = picker.continuation;
  if (parked && parked.sourceSessionId !== sessionId) picker.dismissContinuation();
  void picker.load({ sessionId });
}

/**
 * Identifies the stream `sendMessage` currently owns. A rebind (or any later
 * send) supersedes an in-flight one: the superseded reader must stop appending
 * into the store, or another tenant's assistant output lands in the new chat
 * (#5684).
 */
let activeStreamToken = 0;

/**
 * Identifies the request that currently owns WHICH session the store is bound
 * to (create / load / switch / close). Each such request takes a new token; a
 * response arriving after a newer one began is stale and must not rebind the
 * store — a late create for an abandoned investigation would otherwise
 * overwrite the session (and live stream) the user has since moved to.
 */
let sessionOwnerToken = 0;
const claimSessionOwnership = (): (() => boolean) => {
  const token = ++sessionOwnerToken;
  return () => sessionOwnerToken === token;
};
/** The token a create/load/switch just claimed (called right after starting it): true while nothing newer has. */
const ownershipAsOfNow = (): (() => boolean) => {
  const token = sessionOwnerToken;
  return () => sessionOwnerToken === token;
};

/**
 * True while sendMessage re-sends a message after rolling a Wisp session (at
 * the turn limit, or because the server had expired it): a second refusal on
 * the fresh session is shown, not retried.
 */
let resendingAfterRoll = false;

/** The prompt `askOnPickedTab` will send once the pane it is opening is ready. */
let openingWithPrompt: string | null = null;

/**
 * A Wisp thread is one conversation; its sessions are chunks. Open the next
 * one under the same grant and focus — what setWispFocus does for a focus
 * change. True when the store is bound to the new session.
 *
 * At the turn limit (`ai_sessions.max_turns`) the spent chunk is closed first
 * (its summary lands on the thread). `closeOld: false` (#11430) is for a
 * session the server already expired: it is retired there, and a close would
 * re-stamp it 'closed'.
 */
async function rollWispSession(get: AiGet, model?: AiModelChoice, opts: { closeOld?: boolean } = {}): Promise<boolean> {
  const w = get().wisp;
  if (!w) return false;
  // The thread keeps its model across chunks: the pick for the refused
  // message, else the model the spent session ran on (when the user may pick).
  const picker = useAiModelPickerStore.getState().choices;
  const carried: AiModelChoice | undefined = model
    ?? (picker?.allowUserChoice && picker.current?.offeringId
      ? { offeringId: picker.current.offeringId, options: { ...(picker.current.options ?? {}) } }
      : undefined);
  const oldSessionId = get().sessionId;
  if (oldSessionId && opts.closeOld === false) {
    // What a successful close does to the picker: it belongs to the old session.
    resetModelPicker();
  } else if (oldSessionId) {
    await get().closeSession();
    // A failed close leaves the old session bound (and open on the server);
    // the roll goes ahead, but say so rather than letting the next create
    // wipe the error.
    if (get().sessionId === oldSessionId) {
      console.warn(`[AiStore] Could not close Wisp session ${oldSessionId} at the turn limit; rolling anyway:`, get().error);
    }
  }
  useAiStore.setState({ ...CLEARED_SESSION });
  // Closing reset the picker, so the model is handed to the create (it stamps
  // the new session) instead of the next chunk falling back to the default.
  await get().createSession({ wispGrantId: w.grantId, orgId: wispSessionOrgId(w) ?? undefined, ...(carried ? { model: carried } : {}) });
  return get().sessionId !== null && get().wisp?.grantId === w.grantId;
}

/**
 * #9427: the send stream's reader, held so releaseSession can cancel a parked
 * `read()` synchronously — the stream token alone is only noticed after the
 * next chunk arrives.
 */
let currentSendReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

/** #9427: the live attach loop (one per attachCurrent call) and the session it follows. */
let currentAttach: { controller: AbortController; sessionId: string } | null = null;

function abortCurrentAttach(): void {
  const attach = currentAttach;
  currentAttach = null;
  attach?.controller.abort();
}

/**
 * Topology M4 (#6000): the only events a topology investigation turn may
 * render. The server already withholds raw text and tool traffic for such a
 * turn; this is the client-side defense in depth — a generic `content_delta`,
 * tool or plan event arriving on a topology turn is dropped, never rendered.
 */
const TOPOLOGY_TURN_EVENTS: ReadonlySet<AiStreamEvent['type']> = new Set<AiStreamEvent['type']>([
  'message_start', 'topology_progress', 'topology_explanation', 'topology_diagnostic_run',
  'approval_required', 'approval_resolved', 'message_end', 'error', 'done', 'title_updated', 'approval_mode_changed',
]);

/** IDs-only selection of a topology page context, or null for any other context. */
function topologySelectionOf(ctx: unknown): TopologyAiSelection | null {
  if (!ctx || typeof ctx !== 'object') return null;
  const c = ctx as Record<string, unknown>;
  const subject = c.subject as Record<string, unknown> | undefined;
  if (c.type !== 'topology' || typeof c.siteId !== 'string' || typeof c.graphRevision !== 'string'
    || (c.view !== 'overview' && c.view !== 'physical' && c.view !== 'logical')
    || !subject || (subject.kind !== 'node' && subject.kind !== 'relationship') || typeof subject.id !== 'string') return null;
  return { siteId: c.siteId, subject: { kind: subject.kind, id: subject.id }, view: c.view, graphRevision: c.graphRevision };
}

/** Pin + selection fields for a session loaded from `GET /ai/sessions/:id`. */
function topologyFieldsOf(session: Record<string, unknown> | undefined) {
  const siteId = session?.type === 'topology' && typeof session.topologySiteId === 'string' ? session.topologySiteId : null;
  const selection = siteId ? topologySelectionOf(session?.contextSnapshot) : null;
  return {
    topologySiteId: siteId,
    topologySelection: selection && selection.siteId === siteId ? selection : null,
    topologyPhase: null,
    topologyRunId: null,
  };
}

type AiSet = (partial: Partial<AiState> | ((s: AiState) => Partial<AiState>)) => void;
type AiGet = () => AiState;

const SIDEBAR_SURFACE: AiNotifySurface = { kind: 'sidebar' };

/**
 * #9429: run one notification step; a notification problem must never reach
 * a stream loop (the turn would stop rendering).
 */
function notifySafely(step: () => void): void {
  try {
    step();
  } catch (err) {
    console.warn('[AiStore] Chat notification step failed:', err);
  }
}

/**
 * #9429: the side panel's notification context. A Wisp thread renders on its
 * own page without the panel, so it counts as showing the chat (only a hidden
 * or unfocused page notifies for it). A click opens the panel.
 */
function sidebarNotifyContext(get: AiGet): AiNotifyContext {
  const s = get();
  return {
    sessionId: s.sessionId,
    surfaceVisible: s.isOpen || s.wisp !== null,
    onOpen: () => get().open(),
  };
}

/** #9429: hand one applied stream event (send or attach) to the notification tracker. */
function notifySidebarEvent(get: AiGet, event: AiStreamEvent): void {
  notifySafely(() => noteAiTurnEvent(event.type, SIDEBAR_SURFACE, sidebarNotifyContext(get)));
}

/** #9429: the user is looking at the panel's conversation: drop its notifications. */
function closeSidebarNotifications(sessionId: string | null): void {
  notifySafely(() => closeAiNotification(SIDEBAR_SURFACE, sessionId));
}

/** Per-attempt bookkeeping of one attach (one GET …/stream). */
interface AttachAttempt {
  /** False once a newer send/rebind/release/attach took the store over. */
  owns: () => boolean;
  /** Aborts this attempt's reader (stale writer, or a missing anchor). */
  abort: () => void;
  topology: boolean;
  currentAssistantId: string | null;
}

/**
 * #9427: the one place attach-delivered events reach the store (the seam
 * #9429's notifications will hook). Guarded by the attach token and the session
 * owner: a superseded attach stops its reader and writes nothing.
 */
function applyAttachEvent(set: AiSet, get: AiGet, event: AiStreamEvent, attempt: AttachAttempt): boolean {
  if (!attempt.owns()) {
    attempt.abort();
    return false;
  }
  attempt.currentAssistantId = processStreamEvent(event, set, get, attempt.currentAssistantId);
  // #9429: a topology investigation turn belongs to its own panel: no notifications.
  if (!attempt.topology) notifySidebarEvent(get, event);
  // Same rule as a topology send: the events that normally withdraw an approval
  // card never reach a topology turn, so the run announcement or the turn's end does.
  if (attempt.topology && (event.type === 'done' || event.type === 'topology_diagnostic_run')) set({ pendingApproval: null });
  return true;
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

type AttachLoopReady = 'ready' | 'not_found' | 'stopped';

/**
 * #9427 (spec §3.5): attach the bound session's current turn and keep it
 * applied until the turn ends. One attach covers one turn; a running attach
 * that ends without `done` re-attaches per W1's shouldReattach/attachBackoffMs
 * (Gate B #6). When the loop stops without `done`: one messages re-read (only
 * if the loop saw or retried anything), `isStreaming:false`,
 * `joinedMidResponse:false`, `error` untouched. `not_found` unbinds like
 * loadSession's 404 path.
 *
 * `ready` settles once a snapshot is applied (or the loop ends first);
 * `finished` when the loop ends. Neither rejects.
 */
function startAttach(
  set: AiSet,
  get: AiGet,
  opts: { afterClosedOr409?: boolean } = {},
): { ready: Promise<AttachLoopReady>; finished: Promise<void> } {
  const sessionId = get().sessionId;
  if (!sessionId) {
    const stopped = Promise.resolve<AttachLoopReady>('stopped');
    return { ready: stopped, finished: stopped.then(() => undefined) };
  }

  const streamToken = ++activeStreamToken;
  abortCurrentAttach();
  const controller = new AbortController();
  const self = { controller, sessionId };
  currentAttach = self;
  const untrack = trackAttach(controller);

  // The attach follows the BOUND session, not a bind attempt: a create/load/
  // switch/adopt/close that is still in flight (or fails) leaves it running,
  // so a failed rebind cannot strand a spinner. A committed rebind changes
  // `sessionId` (and aborts this controller, see the store subscription); a
  // newer send, release or attach takes the stream token.
  const owns = () =>
    !controller.signal.aborted
    && activeStreamToken === streamToken
    && get().sessionId === sessionId;
  const topology = get().topologySiteId !== null;
  const filter = topology ? (e: AiStreamEvent) => TOPOLOGY_TURN_EVENTS.has(e.type) : undefined;
  // #9429: the turn this attach follows starts with no failure reported.
  if (!topology) notifySafely(() => resetAiTurnNotify(SIDEBAR_SURFACE));

  let settleReady!: (r: AttachLoopReady) => void;
  const ready = new Promise<AttachLoopReady>((resolve) => { settleReady = resolve; });

  /** One owner-guarded messages re-read (reconciliation). */
  const rehydrate = async (): Promise<void> => {
    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}`);
      if (!owns()) return;
      if (!res.ok) {
        console.warn('[AI] Attach re-hydrate failed: HTTP', res.status);
        return;
      }
      const data = await res.json();
      if (!owns()) return;
      set({ messages: mapMessagesFromApi(data.messages || []) });
    } catch (err) {
      console.warn('[AI] Attach re-hydrate failed:', err);
    }
  };

  const run = async (): Promise<void> => {
    const cycle = { attempt: 0, afterClosedOr409: !!opts.afterClosedOr409 };
    let anchorRetried = false;
    // Whether a stop re-reads messages: something may have changed since the
    // hydrate (a refused send, a running snapshot, a re-attach).
    let reconcileOnStop = cycle.afterClosedOr409;
    for (;;) {
      if (!owns()) return;
      const attemptController = new AbortController();
      const abortAttempt = () => attemptController.abort();
      controller.signal.addEventListener('abort', abortAttempt, { once: true });
      const attempt: AttachAttempt = { owns, abort: abortAttempt, topology, currentAssistantId: null };
      const seen: { snapshot: AiAttachState | null; messagesBefore: AiMessage[] | null; anchorMissing: boolean; rehydrateOnDone: boolean } = {
        snapshot: null, messagesBefore: null, anchorMissing: false, rehydrateOnDone: false,
      };

      const { finished } = attachAiSession(sessionId, {
        signal: attemptController.signal,
        filter,
        onEvent: (event) => {
          if (event.type !== 'attach_state') {
            applyAttachEvent(set, get, event, attempt);
            return;
          }
          if (owns() && !anchorRetried && attachAnchorMissing(event, get().messages)) {
            // Hydrated before this turn's user row was written: re-read, then
            // attach once more (Advisor findings 2 and 4).
            seen.anchorMissing = true;
            abortAttempt();
            return;
          }
          const messagesBefore = get().messages;
          if (!applyAttachEvent(set, get, event, attempt)) return;
          seen.messagesBefore = messagesBefore;
          seen.snapshot = event;
          // The reply on screen is not the full persisted turn: re-read on done.
          seen.rehydrateOnDone = event.turn === 'running'
            && (event.partial || event.turnUserMessageId === null || attachAnchorMissing(event, messagesBefore));
          settleReady('ready');
        },
      });
      let outcome: AttachOutcome;
      try {
        outcome = await finished;
      } finally {
        controller.signal.removeEventListener('abort', abortAttempt);
      }
      if (!owns()) return;

      if (seen.anchorMissing) {
        anchorRetried = true;
        await rehydrate();
        continue;
      }
      const applied = seen.snapshot;
      if (applied?.turn === 'running') reconcileOnStop = true;

      if (outcome.kind === 'done') {
        if (seen.rehydrateOnDone) await rehydrate();
        return;
      }
      if (outcome.kind === 'idle') {
        // Gate B #15: a turn ran on this instance (possibly finishing between
        // the hydrate and this attach) — re-read once.
        if (applied?.turnId != null || reconcileOnStop) await rehydrate();
        return;
      }
      if (outcome.kind === 'not_found') {
        settleReady('not_found');
        set({
          sessionId: null, sessionOrgId: null, messages: [], transcriptPurgedAt: null, isLoading: false,
          isStreaming: false, joinedMidResponse: false, pendingApproval: null, pendingPlan: null, activePlan: null,
        });
        return;
      }
      if (shouldReattach(outcome, cycle)) {
        // The next snapshot replays the turn from scratch: un-apply this one.
        if (applied?.turn === 'running' && seen.messagesBefore) set({ messages: seen.messagesBefore });
        if (outcome.kind === 'closed') cycle.afterClosedOr409 = true;
        reconcileOnStop = true;
        await sleep(attachBackoffMs(cycle.attempt), controller.signal);
        cycle.attempt += 1;
        continue;
      }
      if (outcome.kind === 'error') console.warn('[AI] Attach failed:', outcome.message);
      if (reconcileOnStop) await rehydrate();
      if (owns()) set({ isStreaming: false, joinedMidResponse: false });
      return;
    }
  };

  const finished = run()
    .catch((err) => {
      console.error('[AI] Attach loop failed:', err);
      if (owns()) set({ isStreaming: false, joinedMidResponse: false });
    })
    .finally(() => {
      untrack();
      if (currentAttach === self) currentAttach = null;
      settleReady('stopped');
    });
  return { ready, finished };
}

/**
 * #9427 W2: a send refused because another turn is running (Gate B #7). Drop
 * the refused bubble, put its text back in the composer, no error banner, and
 * attach to the running turn. #9428's retry will call this with neither
 * option: it keeps its original bubble and has no fresh text to restore.
 */
function attachAfterTurnInProgress(
  set: AiSet,
  get: AiGet,
  refused: { dropMessageId?: string; restoreDraft?: string },
): void {
  set((s) => ({
    messages: refused.dropMessageId ? s.messages.filter((m) => m.id !== refused.dropMessageId) : s.messages,
    isStreaming: false,
    ...(refused.restoreDraft !== undefined ? { composerDraft: restoredDraft(refused.restoreDraft, s.composerDraft) } : {}),
  }));
  void get().attachCurrent({ afterClosedOr409: true });
}

export const useAiStore = create<AiState>()(
  persist(
    (set, get) => ({
  isOpen: false,
  sessionId: null,
  sessionOrgId: null,
  hydratedSessionId: null,
  messages: [],
  chatRuns: {},
  isStreaming: false,
  isLoading: false,
  error: null,
  errorCode: null,
  errorDetail: null,
  retryTarget: null,
  errorStatus: null,
  topologySiteId: null,
  topologySelection: null,
  topologyPhase: null,
  topologyRunId: null,
  pageContext: null,
  pendingApproval: null,
  pendingPlan: null,
  activePlan: null,
  approvalMode: 'per_step' as AiApprovalMode,
  isPaused: false,
  sessions: [],
  showHistory: false,
  isInterrupting: false,
  isFlagged: false,
  flagReason: null,
  transcriptPurgedAt: null,
  m365Connections: [],
  selectedM365ConnectionId: null,
  boundM365ConnectionId: null,
  thinking: false,
  turnModel: null,
  refusalAlternatives: [],
  joinedMidResponse: false,
  composerDraft: '',
  composerFocusRequest: 0,
  wispPageThreadId: null,
  wispPageComposerFocusRequest: 0,
  wispTalkFocusRequest: null,
  wisp: null,
  panelTab: 'session',
  plainTabSessionId: null,
  sessionWispGrantId: null,
  wispTabResume: null,

  toggle: () => {
    if (wispPageHoldsChat(get())) {
      get().focusWispPageComposer();
      return;
    }
    if (get().isOpen) {
      get().close();
      return;
    }
    void reassertSessionTab();
    revealPane();
  },
  open: () => {
    // As toggle: "Open session" links and the talk flows must not open a pane
    // that would only hand off to the page. Shows the bound conversation as it
    // is — a caller that just bound a Wisp session means that one.
    if (wispPageHoldsChat(get())) {
      get().focusWispPageComposer();
      return;
    }
    revealPane();
  },
  openOnPickedTab: async () => {
    if (wispPageHoldsChat(get())) {
      get().focusWispPageComposer();
      return;
    }
    const swapped = reassertSessionTab();
    // Only the id of a conversation survives a page load. Read it here, before
    // the open pane's own restore does, so that it can be waited for (#14155).
    const { sessionId, hydratedSessionId, messages, isLoading } = get();
    const restored = sessionId && hydratedSessionId !== sessionId && messages.length === 0 && !isLoading
      ? get().loadSession(sessionId)
      : undefined;
    revealPane();
    await swapped;
    await restored;
  },
  askOnPickedTab: async (prompt) => {
    // The same action clicked again while its first click still opens the pane.
    if (openingWithPrompt === prompt) return;
    openingWithPrompt = prompt;
    try {
      await get().openOnPickedTab();
    } finally {
      openingWithPrompt = null;
    }
    const { sessionId, hydratedSessionId, isLoading, isStreaming, panelTab, sessionWispGrantId } = get();
    const unread = sessionId !== null && hydratedSessionId !== sessionId;
    // Kept from an earlier page load, and only now known to be Wisp's: not what
    // the Breeze AI tab was asked for.
    const wispUnasked = sessionId !== null && panelTab === 'session' && sessionWispGrantId !== null;
    if (isLoading || isStreaming || unread || wispUnasked) {
      set((s) => ({ composerDraft: restoredDraft(prompt, s.composerDraft) }));
      return;
    }
    await get().sendMessage(prompt);
  },
  close: () => {
    releaseDock('ai');
    set({ isOpen: false });
  },
  // A claim on the thread an open pane shows hands off to the page (a client
  // navigation to /wisp carries the pane in open, or History picks that
  // thread): a pane left open would be a dead end, and closing it makes it
  // inert, so focus moves to the page's composer as focusWispPageComposer does.
  setWispPageThreadId: (threadId) => {
    const s = get();
    if (s.isOpen && wispPaneHandedOff({ ...s, wispPageThreadId: threadId })) {
      set({ wispPageThreadId: threadId });
      get().focusWispPageComposer();
      return;
    }
    set({ wispPageThreadId: threadId });
  },
  focusWispPageComposer: () => {
    // #9429: the page composer is where the user now looks at this
    // conversation, as opening the pane would be: drop its notifications.
    closeSidebarNotifications(get().sessionId);
    releaseDock('ai');
    set((s) => ({ isOpen: false, wispPageComposerFocusRequest: s.wispPageComposerFocusRequest + 1 }));
  },
  clearError: () => set({ error: null, errorCode: null, errorDetail: null, retryTarget: null, errorStatus: null }),

  setPageContext: (ctx) =>
    set((s) =>
      pageContextOrgMismatch(ctx, s.sessionOrgId)
        ? (resetModelPicker(), { pageContext: ctx, ...CLEARED_SESSION })
        : { pageContext: ctx },
    ),

  createSession: async (opts) => {
    const ownsSession = claimSessionOwnership();
    // A different chat begins: the previous chat's pick must not ride along.
    // (A pick handed in via opts.model is the one this create commits.)
    if (!opts?.model) useAiModelPickerStore.getState().clearSelection();
    set({ isLoading: true, error: null, errorCode: null, errorDetail: null, retryTarget: null, errorStatus: null });
    const { pageContext: storeContext, selectedM365ConnectionId, approvalMode } = get();
    const pageContext = opts?.pageContext ?? storeContext;
    const topology = pageContext?.type === 'topology';
    if (topology) {
      // Topology M4 (#6000) "Explain this": the ONLY model-start path of an
      // investigation, so its outcome is always surfaced (runAction). Sent
      // alone — the server pins the session to the authorized site and
      // refuses a device or M365 binding.
      const selection = topologySelectionOf(pageContext);
      const errorFallback = i18n.t('topology:ai.startFailed');
      // Take the shared store over from whatever it was streaming: a superseded
      // stream must stop writing, and a stale `isStreaming` would make the
      // investigation's first sendMessage a silent no-op.
      const streamToken = ++activeStreamToken;
      /** False once a newer create/load/switch or a newer send took the store over. */
      const ownsCreate = () => ownsSession() && activeStreamToken === streamToken;
      set({ isStreaming: false, isInterrupting: false, pendingApproval: null, pendingPlan: null, activePlan: null });
      try {
        const data = await runAction<{ id: string; orgId?: string | null }>({
          request: () => fetchWithAuth('/ai/sessions', {
            method: 'POST',
            body: JSON.stringify({ pageContext, approvalMode }),
          }),
          errorFallback,
          successMessage: i18n.t('topology:ai.started'),
        });
        if (!ownsCreate()) return;
        set({
          sessionId: data.id,
          sessionOrgId: data.orgId ?? null,
          hydratedSessionId: data.id,
          sessionWispGrantId: null,
          messages: [],
          isLoading: false,
          isFlagged: false,
          flagReason: null,
          transcriptPurgedAt: null,
          boundM365ConnectionId: null,
          pendingApproval: null,
          topologySiteId: selection?.siteId ?? null,
          topologySelection: selection,
          topologyPhase: null,
          topologyRunId: null,
        });
      } catch (err) {
        handleActionError(err, errorFallback);
        if (!ownsCreate()) return;
        set({
          error: err instanceof Error ? err.message : errorFallback,
          errorCode: err instanceof ActionError ? err.code ?? null : null,
          isLoading: false,
        });
      }
      return;
    }
    // Wisp (W04): while Wisp mode is on, every new conversation stays on the
    // grant, anchored to the thread's focus org (else the grant's org) — the
    // server refuses an explicit org that differs from the focus (409
    // focus_mismatch) rather than re-anchoring silently.
    const wisp = get().wisp;
    const wispGrantId = opts?.wispGrantId ?? wisp?.grantId;
    const wispOrgId = opts?.wispGrantId ? null : wisp ? wispSessionOrgId(wisp) : null;
    try {
      const orgId = opts?.orgId
        ?? wispOrgId
        ?? (pageContextAnchorsOrg(pageContext) || opts?.deviceId ? null : await readSelectedOrgId());
      const res = await fetchWithAuth('/ai/sessions', {
        method: 'POST',
        body: JSON.stringify({
          // #9529: without a page org anchor, the session belongs to the org
          // selected in the header. A device/record page or device task lets
          // the server resolve and anchor to the entity's org instead, and no
          // selection (All organizations) sends nothing.
          orgId: orgId ?? undefined,
          ...(wispGrantId ? { wispGrantId } : {}),
          pageContext: pageContext ?? undefined,
          delegantM365ConnectionId: selectedM365ConnectionId ?? undefined,
          deviceId: opts?.deviceId ?? undefined,
          approvalMode,
          // W05 (Codex review finding 12): a model picked before the first
          // message creates the session ON that model (W03 create contract).
          ...(opts?.model ? { offeringId: opts.model.offeringId, options: opts.model.options } : {}),
        })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        // A refused Wisp create (grant_inactive, focus_mismatch, …) keeps its
        // machine code so the panel can tell it apart; plain chat is unchanged.
        if (wispGrantId && ownsSession()) {
          const code = typeof data?.code === 'string' ? data.code : null;
          // A dead grant must not keep the Wisp header up over a panel with no
          // session; the error banner keeps the server's reason.
          set({ errorCode: code, ...(code && WISP_GRANT_UNUSABLE.has(code) ? { wisp: null } : {}) });
        }
        throw new ActionError(extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.start')), res.status, typeof data?.code === 'string' ? data.code : undefined);
      }
      const data = await res.json();
      if (!ownsSession()) return;
      // w00 A24: the server clears a focus that fell outside the live ceiling
      // and reports `wispFocusOrgId: null`; mirror it and say so.
      const current = get().wisp;
      if (wispGrantId && current?.grantId === wispGrantId && current.focusOrgId && data.wispFocusOrgId === null) {
        set({ wisp: { ...current, focusOrgId: null, focusOrgName: null } });
        showToast({ message: i18n.t('ai:wisp.toast.focusCleared'), type: 'warning' });
      }
      set({
        sessionId: data.id,
        sessionOrgId: data.orgId ?? null,
        hydratedSessionId: data.id,
        sessionWispGrantId: wispGrantId ?? null,
        messages: [],
        isLoading: false,
        isFlagged: false,
        flagReason: null,
        transcriptPurgedAt: null,
        boundM365ConnectionId: data.delegantM365ConnectionId ?? null,
        topologySiteId: null,
        topologySelection: null,
        topologyPhase: null,
        topologyRunId: null,
      });
      if (opts?.model) useAiModelPickerStore.getState().commitSelection();
      void useAiModelPickerStore.getState().load({ sessionId: data.id });
    } catch (err) {
      if (!ownsSession()) return;
      set({
        error: err instanceof Error ? err.message : i18n.t('ai:workspaceChatPanel.errors.start'),
        errorCode: err instanceof ActionError ? err.code ?? null : null,
        errorStatus: err instanceof ActionError ? err.status : null,
        isLoading: false
      });
    }
  },

  // Start a fresh AI session bound to a specific device ("Ask AI about reliability"
  // on the device page). Sets the device page-context, opens the panel, creates a
  // device-scoped session, and — when an initial message is supplied — auto-sends it
  // so the tech gets an answer without retyping the context.
  startDeviceTask: async (deviceId, ctx, initialMessage) => {
    // Work on one device is a direct session, never Wisp: under a grant the
    // create would otherwise carry it, and Wisp hands device work to a
    // specialist run instead of doing it here.
    unbindWisp();
    useAiModelPickerStore.getState().clearSelection();
    claimDock('ai');
    set({ pageContext: ctx, sessionId: null, sessionOrgId: null, messages: [], isFlagged: false, flagReason: null, transcriptPurgedAt: null, isOpen: true });
    const creating = get().createSession({ deviceId });
    const ownsCreate = ownershipAsOfNow(); // createSession claimed synchronously.
    await creating;
    // Only send if the session was actually created — createSession leaves
    // sessionId null and sets `error` on failure; sending then would be session-less.
    // And only into that session: a pane that moved on meanwhile (a tab click)
    // holds another conversation, and a device task never runs under Wisp.
    if (initialMessage && initialMessage.trim() && ownsCreate() && get().sessionId) {
      await get().sendMessage(initialMessage);
    }
  },

  loadSession: async (sessionId: string) => {
    const ownsSession = claimSessionOwnership();
    closeSidebarNotifications(sessionId);
    // Another chat's pick must never ride on this chat's next message.
    if (get().sessionId !== sessionId) useAiModelPickerStore.getState().clearSelection();
    // The code (and status) go with the banner: a refused send's credits_exhausted must not
    // outlive it into another conversation (the Wisp header suppresses its notice on it).
    set({ isLoading: true, error: null, errorCode: null, errorDetail: null, retryTarget: null, errorStatus: null });
    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}`);
      if (!ownsSession()) return;
      if (!res.ok) {
        if (res.status === 404) {
          set({ sessionId: null, sessionOrgId: null, messages: [], isLoading: false });
        } else {
          set({ error: i18n.t('ai:workspaceChatPanel.errors.sessionLoad'), isLoading: false });
        }
        return;
      }
      const data = await res.json();
      if (!ownsSession()) return;
      // #9427: only chat sessions are reachable here; any other type (e.g. a
      // persisted script_builder id) is handled exactly like the 404 above.
      if (!isChatSessionType(data.session?.type)) {
        set({ sessionId: null, sessionOrgId: null, messages: [], isLoading: false });
        return;
      }
      if (data.session?.status !== 'active') {
        set({ sessionId: null, sessionOrgId: null, messages: [], isLoading: false });
        return;
      }

      // Only the session id survives a reload, so the org arrives here — this is
      // where a persisted Org A session opened on an Org B device page is
      // caught and dropped (#5684).
      const restoredOrgId: string | null = data.session.orgId ?? null;
      if (pageContextOrgMismatch(get().pageContext, restoredOrgId)) {
        set({ ...CLEARED_SESSION, isLoading: false });
        resetModelPicker();
        return;
      }

      const messages = mapMessagesFromApi(data.messages || []);

      set({
        // #9427: another chat's running turn (and its cards) is not this one's;
        // this chat's attach sets them from its own snapshot.
        ...(get().sessionId !== sessionId ? SWITCHED_TURN_STATE : {}),
        sessionId,
        sessionOrgId: restoredOrgId,
        hydratedSessionId: sessionId,
        sessionWispGrantId: grantIdOf(data.session),
        messages,
        isLoading: false,
        isPaused: !!data.session.pausedAt,
        isFlagged: !!data.session.flaggedAt,
        flagReason: data.session.flagReason ?? null,
        transcriptPurgedAt: data.session.transcriptPurgedAt ?? null,
        boundM365ConnectionId: data.session.delegantM365ConnectionId ?? null,
        turnModel: (data.session.lastTurnModel ?? null) as AiTurnModel | null,
        thinking: false,
        refusalAlternatives: [],
        ...topologyFieldsOf(data.session),
        wisp: wispForLoadedSession(get().wisp, data.session),
      });
      adoptSessionModelPicker(sessionId);
      // #9427: a successful, still-owned hydrate — join the turn if one runs.
      void get().attachCurrent();
      void rehydrateWispForSession(sessionId, data.session);
    } catch (err) {
      if (!ownsSession()) return;
      set({
        sessionId: null,
        sessionOrgId: null,
        messages: [],
        error: err instanceof Error ? err.message : i18n.t('ai:workspaceChatPanel.errors.sessionLoad'),
        isLoading: false
      });
    }
  },

  loadSessions: async () => {
    try {
      const res = await fetchWithAuth('/ai/sessions?status=active');
      if (!res.ok) {
        console.error('[AI] Failed to load sessions: HTTP', res.status);
        return;
      }
      const data = await res.json();
      set({ sessions: data.data || [] });
    } catch (err) {
      console.error('[AI] Failed to load sessions:', err);
    }
  },

  sendMessage: async (content: string, opts?: { retry?: boolean }) => {
    const trimmedContent = content.trim();
    if (!trimmedContent) return;

    const { sessionId, isStreaming, isLoading } = get();

    if (isStreaming || isLoading) return;

    // #9428: a retry re-runs the failed turn on its existing bubble (the last
    // user message, with this exact text). Without one there is nothing to
    // re-run, and this is an ordinary send.
    const retriedBubble = opts?.retry === true && sessionId
      ? [...get().messages].reverse().find((m) => m.role === 'user')
      : undefined;
    const retry = retriedBubble !== undefined && retriedBubble.content === trimmedContent;

    // W05: the composer's pending choice rides on this message — or, for the
    // first message of a new chat, on the session create.
    const model = useAiModelPickerStore.getState().pendingChoice();
    const createdNow = !sessionId;

    if (!sessionId) {
      const creating = get().createSession(model ? { model } : undefined);
      const ownsCreate = ownershipAsOfNow(); // createSession claimed synchronously.
      await creating;
      // The pane moved on while the create was in flight (a tab click, a
      // History pick, "Talk to Wisp"). This message was written for the
      // session it asked for: it must not run in whatever is bound now — a
      // direct-session message would otherwise run under the Wisp grant.
      if (!ownsCreate()) return;
    }

    const currentSessionId = get().sessionId;
    if (!currentSessionId) {
      // The create was refused (its error is shown): the message goes back in the composer.
      set((s) => ({ composerDraft: restoredDraft(trimmedContent, s.composerDraft) }));
      return;
    }

    const userMsgId = retry ? retriedBubble!.id : randomUuid();
    const userMsg: AiMessage = {
      id: userMsgId,
      role: 'user',
      content: trimmedContent,
      createdAt: new Date()
    };

    set((s) => ({
      // A retry keeps the failed turn's bubble; a reply it left mid-stream stops spinning.
      messages: retry ? s.messages.map((m) => (m.isStreaming ? { ...m, isStreaming: false } : m)) : [...s.messages, userMsg],
      isStreaming: true,
      error: null,
      errorCode: null,
      errorDetail: null,
      retryTarget: null,
      pendingApproval: null,
      topologyPhase: null,
      topologyRunId: null,
    }));
    // A topology investigation turn renders only vetted events (see TOPOLOGY_TURN_EVENTS).
    const topologyTurn = get().topologySiteId !== null;
    /**
     * #9428: remember a retryable failure of this turn so "Try again" can
     * re-send it. Never for a topology turn (its panel owns the flow). A turn
     * that was itself a retry stays a retry: its row is stored.
     */
    const rememberFailure = (code: AiErrorCode | string | null, mode?: AiRetryMode) => {
      const { error } = get();
      if (topologyTurn || !error || !isRetryableAiError(code)) return;
      const retryCode = code as AiErrorCode;
      const failedMode = mode ?? retryModeFor(retryCode);
      set({
        retryTarget: {
          sessionId: currentSessionId,
          content: trimmedContent,
          code: retryCode,
          detail: get().errorDetail ?? null,
          mode: retry && failedMode === 'resend' ? 'retry' : failedMode,
          error,
        },
      });
    };

    const streamToken = ++activeStreamToken;
    // This send supersedes any attach (#9427): stop its reader now.
    abortCurrentAttach();
    /** False once this stream has been superseded — by a rebind, or a newer send. */
    const ownsStream = () => activeStreamToken === streamToken && get().sessionId === currentSessionId;
    // #9429: a new turn starts with no failure reported (a route-level stream
    // failure sends `error` with no `done`).
    if (!topologyTurn) notifySafely(() => resetAiTurnNotify(SIDEBAR_SURFACE));
    let heldReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    try {
      const { pageContext } = get();
      const res = await fetchWithAuth(`/ai/sessions/${currentSessionId}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          content: trimmedContent,
          pageContext: pageContext ?? undefined,
          ...(model && !createdNow ? { model } : {}),
          ...(retry ? { retry: true } : {}),
        })
      });

      if (!res.ok) {
        const data = await res.json().catch(() => null);

        const code = data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string'
          ? (data as { code: string }).code : null;

        const refusal = classifySendRefusal(res.status, code);

        if (refusal === 'attach') {
          // A refusal that arrives after a rebind/release belongs to a chat
          // that is no longer on screen: it must not touch this one.
          if (!ownsStream()) return;
          // #9427 (Gate B #7): another turn is running on this conversation
          // (turn_in_progress, or an uncoded 409 from an older API). Join it;
          // the refused text goes back in the composer, no error banner. The
          // pick is kept for the next send (it was never committed).
          // A refused retry keeps the failed turn's bubble (its row is stored)
          // and leaves the composer alone.
          attachAfterTurnInProgress(set, get, retry ? {} : { dropMessageId: userMsgId, restoreDraft: trimmedContent });
          return;
        }

        if (refusal === 'continuation') {
          // W05: the switch cannot resume. The message is parked for the
          // continuation prompt, not lost or errored.
          useAiModelPickerStore.getState().requireContinuation(data as AiContinuationRequired, trimmedContent, currentSessionId);
          set((s) => ({ messages: s.messages.filter((m) => m.id !== userMsgId), isStreaming: false }));
          return;
        }

        if (refusal === 'choose_model') {
          // The chosen / stored model is no longer usable: refresh the menu so
          // the tech can pick another (spec §9.1 "choose another"). The turn
          // was rejected before it ran: drop the optimistic bubble so the
          // transcript matches the server's.
          void useAiModelPickerStore.getState().load({ sessionId: currentSessionId });
          set((s) => ({
            // A refused retry's bubble stays: the failed turn's row is stored.
            messages: retry ? s.messages : s.messages.filter((m) => m.id !== userMsgId),
            error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.send')),
            errorCode: code,
            isStreaming: false,
          }));
          return;
        }

        if (refusal === 'turn_limit' && get().wisp && !resendingAfterRoll) {
          // Nothing ran: roll the thread to a fresh session and carry this
          // message over. The optimistic bubble is re-added by the re-send.
          set((s) => ({ messages: s.messages.filter((m) => m.id !== userMsgId), isStreaming: false }));
          if (!ownsStream()) return;
          if (await rollWispSession(get, model)) {
            resendingAfterRoll = true;
            try {
              await get().sendMessage(trimmedContent);
            } finally {
              resendingAfterRoll = false;
            }
            return;
          }
          set({ error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.send')), errorCode: code });
          return;
        }

        if ((refusal === 'expired' || refusal === 'closed') && get().wisp && !resendingAfterRoll) {
          // #11430: the server retired this session (idle, 24 h cap, or a
          // restart left the row behind) before the turn ran. One thread per
          // grant, so the user never chose this session: open the next one and
          // carry the message over, as at the turn limit — no banner, no toast.
          // The old session is not closed: the server already retired it (and
          // finalizes its thread summary, best effort).
          set((s) => ({ messages: s.messages.filter((m) => m.id !== userMsgId), isStreaming: false }));
          if (!ownsStream()) return;
          if (await rollWispSession(get, model, { closeOld: false })) {
            console.info(`[AiStore] Wisp session ${currentSessionId} was ${refusal === 'closed' ? 'closed elsewhere' : 'expired'}; continuing the thread on a fresh session`);
            resendingAfterRoll = true;
            try {
              await get().sendMessage(trimmedContent);
            } finally {
              resendingAfterRoll = false;
            }
            return;
          }
          // The failed create already said why (keep it); otherwise the 410's own text.
          const composerDraft = restoredDraft(trimmedContent, get().composerDraft);
          set(get().error
            ? { composerDraft }
            : { composerDraft, error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.send')), errorCode: code });
          return;
        }

        if (refusal === 'closed') {
          // #11609: the conversation was closed elsewhere (another tab or the
          // API) before this turn ran, so nothing was stored. Never lose the
          // text: it goes back to the composer, and the banner says what
          // happened in plain words and offers a new session (errorCode drives it).
          if (!ownsStream()) return;
          set((s) => ({
            messages: s.messages.filter((m) => m.id !== userMsgId),
            composerDraft: restoredDraft(trimmedContent, s.composerDraft),
            error: i18n.t('ai:sessionClosed.message'),
            errorCode: code,
            isStreaming: false,
          }));
          return;
        }

        if (refusal === 'credits') {
          // The credit / plan gate refused the turn before it ran (#9450): drop
          // the optimistic bubble like the coded 409s and keep the code so the
          // chat can offer a way forward (Buy credits) instead of bare text.
          set((s) => ({
            messages: retry ? s.messages : s.messages.filter((m) => m.id !== userMsgId),
            error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.send')),
            errorCode: code,
            isStreaming: false,
          }));
          return;
        }

        // refusal === 'error': the generic failure path. The server refused the
        // turn before it ran (e.g. 503 ai_not_configured), so it never stored
        // the message: drop the optimistic bubble and give the text back to the
        // composer (#10108), keeping the error banner. (A refused retry keeps
        // its bubble: the failed turn's row is stored.) #9428: an uncoded
        // refusal is classified by status, so a 5xx can be re-sent; the
        // body's own code always wins (surfaces switch on it).
        if (!ownsStream()) return;
        const failureCode = code ?? classifyHttpFailure(res.status);
        set((s) => ({
          messages: retry ? s.messages : s.messages.filter((m) => m.id !== userMsgId),
          ...(retry ? {} : { composerDraft: restoredDraft(trimmedContent, s.composerDraft) }),
          error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.send')),
          errorCode: failureCode,
          isStreaming: false,
        }));
        rememberFailure(failureCode);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error(i18n.t('ai:errors.noResponseBody'));
      heldReader = reader;
      currentSendReader = reader;

      const decoder = new TextDecoder();
      let buffer = '';
      let currentAssistantId: string | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          if (ownsStream()) useAiModelPickerStore.getState().commitSelection();
          break;
        }
        // The chat can rebind to another org mid-response (#5684). Drop the
        // rest of this stream rather than replay it into whatever session is
        // live now — its content belongs to the previous tenant.
        if (!ownsStream()) {
          await reader.cancel().catch(() => undefined);
          return;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (line.startsWith('data:')) {
            const jsonStr = line.slice(5).trim();
            if (!jsonStr) continue;

            try {
              const event = JSON.parse(jsonStr) as AiStreamEvent;
              if (!ownsStream()) break;
              if (topologyTurn && !TOPOLOGY_TURN_EVENTS.has(event.type)) continue;
              currentAssistantId = processStreamEvent(event, set, get, currentAssistantId);
              if (!topologyTurn) notifySidebarEvent(get, event);
              // The tool_result / unattended_release events that normally withdraw
              // an approval card never reach a topology turn: withdraw it when the
              // run is announced or the turn ends (decided elsewhere, or timed out).
              if (topologyTurn && (event.type === 'done' || event.type === 'topology_diagnostic_run')) set({ pendingApproval: null });
            } catch (parseErr) {
              console.error('[AI] Failed to parse SSE event:', jsonStr.slice(0, 200), parseErr);
            }
          }
        }
      }

      // The turn spent the session's last turns mid-loop: the next send would
      // be refused, so under Wisp roll to a fresh session now and ask for the
      // message again (work may have run partway — never re-send by itself).
      if (ownsStream() && get().errorCode === 'turn_limit_reached' && get().wisp) {
        if (await rollWispSession(get)) set({ error: i18n.t('ai:wisp.turnLimitRolled'), errorCode: 'turn_limit_reached' });
      }
      // #9428: the turn ended on a coded stream error (timeout, provider error,
      // the route's own stream failure).
      if (ownsStream()) rememberFailure(get().errorCode);
    } catch (err) {
      // A superseded stream must not raise an error on the session that
      // replaced it — its failure is no longer anything the user can act on.
      if (!ownsStream()) return;
      set({
        error: err instanceof Error ? err.message : i18n.t('ai:workspaceChatPanel.errors.send'),
        // #9428: the request or its stream broke; the turn may still have run.
        errorCode: 'disconnect',
        errorDetail: null,
        isStreaming: false
      });
      rememberFailure('disconnect');
      if (!topologyTurn) notifySafely(() => noteAiStreamFailure(SIDEBAR_SURFACE, sidebarNotifyContext(get)));
    } finally {
      if (heldReader && currentSendReader === heldReader) currentSendReader = null;
      if (activeStreamToken === streamToken && get().isStreaming) {
        set({ isStreaming: false });
      }
    }
  },

  retryLastTurn: async () => {
    const state = get();
    const target = state.retryTarget;
    // Only the failure the banner still shows, on the chat that failed, with
    // nothing running (a double click finds isStreaming / isLoading set).
    if (!target || target.error !== state.error || state.isStreaming || state.isLoading || state.topologySiteId !== null) return;
    if (target.sessionId !== state.sessionId) {
      set({ retryTarget: null });
      return;
    }
    if (target.mode === 'retry') {
      await get().sendMessage(target.content, { retry: true });
      return;
    }
    if (target.mode === 'resend') {
      // Nothing was stored: an ordinary send. Its text went back to the
      // composer; empty it unless the technician has since changed it.
      if (get().composerDraft.trim() === target.content) set({ composerDraft: '' });
      await get().sendMessage(target.content);
      return;
    }
    // reload_first: the stream broke, so the turn may have finished, still be
    // running, or never have reached the server. The stored transcript says
    // which; never re-send a turn that ran (its tools may have, too).
    // Read without touching the chat (loadSession's failure path would clear
    // it); isLoading holds off a second click meanwhile.
    set({ isLoading: true });
    const reloaded = await openAiSession(target.sessionId);
    if (get().sessionId !== target.sessionId) {
      set({ isLoading: false });
      return;
    }
    if (reloaded.kind === 'error') {
      // The reload failed too: say so, and keep offering the retry.
      set({ isLoading: false, error: reloaded.message, retryTarget: { ...target, error: reloaded.message } });
      return;
    }
    if (reloaded.kind !== 'ok') {
      // Gone or closed elsewhere: the ordinary load shows that state.
      set({ isLoading: false, retryTarget: null });
      await get().loadSession(target.sessionId);
      return;
    }
    set({ isLoading: false, messages: reloaded.messages, error: null, errorCode: null, errorDetail: null, retryTarget: null });
    const after = get();
    const last = after.messages[after.messages.length - 1];
    if (last?.role === 'user' && last.content === target.content) {
      // Stored, unanswered: re-run it on that row. A turn still running is
      // refused 409 and attached to instead.
      await get().sendMessage(target.content, { retry: true });
      return;
    }
    const lastUser = [...after.messages].reverse().find((m) => m.role === 'user');
    // Answered: the reloaded transcript shows the reply.
    if (lastUser?.content === target.content) return;
    // Never stored: send it as a new message.
    await get().sendMessage(target.content);
  },

  approveExecution: async (executionId: string, approved: boolean) => {
    const { sessionId } = get();
    if (!sessionId) return;

    const result = await decideChatToolExecution(
      `/ai/sessions/${sessionId}/approve/${executionId}`,
      approved,
      i18n.t('ai:errors.approval'),
    );
    if (result.kind === 'decided') {
      set({ pendingApproval: null });
      return;
    }
    // #9431: decided elsewhere first — show that decision on the card. A
    // policy refusal keeps the card pending and links it to Approvals. Any
    // other failure was already toasted.
    const patch = result.kind === 'already_decided'
      ? { resolution: result.outcome }
      : result.kind === 'policy_refused'
        ? { policyRefusal: result.refusal }
        : null;
    if (!patch) return;
    set((s) => (s.pendingApproval?.executionId === executionId
      ? { pendingApproval: { ...s.pendingApproval, ...patch } }
      : {}));
  },

  clearPendingApproval: () => set({ pendingApproval: null }),

  recheckPendingApproval: () => {
    const { sessionId, pendingApproval } = get();
    if (!sessionId || !pendingApproval || pendingApproval.resolution) return;
    // A live stream delivers approval_resolved itself.
    if (currentAttach || currentSendReader) return;
    void get().attachCurrent();
  },

  approvePlan: async (approved: boolean) => {
    const { sessionId } = get();
    if (!sessionId) return;

    const plan = get().pendingPlan;
    const result = await decideChatPlan(`/ai/sessions/${sessionId}/approve-plan`, approved, i18n.t('ai:errors.planApproval'));
    if (result.kind === 'policy_refused') {
      // The organization's approval policy refused the approve: the plan is
      // still waiting, and the card links to its request on the Approvals page.
      const current = get().pendingPlan;
      if (current && current.planId === plan?.planId) {
        set({ pendingPlan: { ...current, policyRefusal: result.refusal } });
      }
      return;
    }
    if (result.kind === 'failed') return;
    if (approved) {
      if (plan) {
        set({
          pendingPlan: null,
          activePlan: {
            planId: plan.planId,
            steps: plan.steps,
            currentStepIndex: 0,
            status: 'executing',
          },
        });
      }
    } else {
      set({ pendingPlan: null });
    }
  },

  abortPlan: async () => {
    const { sessionId } = get();
    if (!sessionId) return;

    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}/abort-plan`, {
        method: 'POST'
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        set({ error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.abortPlan')) });
        return;
      }
      set({ activePlan: null });
    } catch (err) {
      console.error('[AI] Plan abort failed:', err);
      set({ error: i18n.t('ai:workspaceChatPanel.errors.abortPlan') });
    }
  },

  pauseAi: async (paused: boolean) => {
    const { sessionId } = get();
    if (!sessionId) return;

    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}/pause`, {
        method: 'POST',
        body: JSON.stringify({ paused })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        set({ error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.pause')) });
        return;
      }
      set({ isPaused: paused });
    } catch (err) {
      console.error('[AI] Pause failed:', err);
      set({ error: i18n.t('ai:workspaceChatPanel.errors.pause') });
    }
  },

  closeSession: async () => {
    const { sessionId } = get();
    if (!sessionId) return;
    const ownsSession = claimSessionOwnership();

    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}`, { method: 'DELETE' });
      if (!ownsSession()) return;
      if (!res.ok) {
        set({ error: i18n.t('ai:errors.closeSession') });
        return;
      }
      set({ sessionId: null, sessionOrgId: null, messages: [], transcriptPurgedAt: null, boundM365ConnectionId: null, isStreaming: false, joinedMidResponse: false });
      resetModelPicker();
    } catch (err) {
      console.error('[AI] Failed to close session:', err);
      set({ error: i18n.t('ai:errors.closeSession') });
    }
  },

  toggleHistory: () => set((s) => ({ showHistory: !s.showHistory })),

  interruptResponse: async () => {
    const { sessionId } = get();
    if (!sessionId) return;

    set({ isInterrupting: true });
    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}/interrupt`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.interrupted === false) {
        set({ error: data.reason || i18n.t('ai:workspaceChatPanel.errors.interrupt') });
      }
    } catch (err) {
      console.error('[AI] Interrupt failed:', err);
      set({ error: i18n.t('ai:workspaceChatPanel.errors.interrupt') });
    } finally {
      set({ isInterrupting: false });
    }
  },

  switchSession: async (sessionId: string) => {
    const ownsSession = claimSessionOwnership();
    // Another chat's pick must never ride on this chat's next message.
    if (get().sessionId !== sessionId) useAiModelPickerStore.getState().clearSelection();
    // As loadSession: the code (and status) go with the banner.
    set({ showHistory: false, isLoading: true, error: null, errorCode: null, errorDetail: null, retryTarget: null, errorStatus: null });
    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}`);
      if (!res.ok) throw new Error(i18n.t('ai:workspaceChatPanel.errors.sessionLoad'));
      const data = await res.json();
      if (!ownsSession()) return;
      // #9427: only chat sessions are reachable; any other type takes the same
      // path as a non-OK response (the current session stays bound).
      if (!isChatSessionType(data.session?.type)) throw new Error(i18n.t('ai:workspaceChatPanel.errors.sessionLoad'));

      const messages = mapMessagesFromApi(data.messages || []);

      set({
        // #9427: another chat's running turn (and its cards) is not this one's;
        // this chat's attach sets them from its own snapshot.
        ...(get().sessionId !== sessionId ? SWITCHED_TURN_STATE : {}),
        sessionId,
        // An explicit pick from the history panel is authoritative — it is not
        // dropped on an org mismatch, but the org is recorded so a later page
        // navigation can rebind (#5684).
        sessionOrgId: data.session?.orgId ?? null,
        hydratedSessionId: sessionId,
        sessionWispGrantId: grantIdOf(data.session),
        messages,
        isLoading: false,
        isPaused: !!data.session?.pausedAt,
        isFlagged: !!data.session?.flaggedAt,
        flagReason: data.session?.flagReason ?? null,
        transcriptPurgedAt: data.session?.transcriptPurgedAt ?? null,
        boundM365ConnectionId: data.session?.delegantM365ConnectionId ?? null,
        turnModel: (data.session?.lastTurnModel ?? null) as AiTurnModel | null,
        thinking: false,
        refusalAlternatives: [],
        ...topologyFieldsOf(data.session),
        wisp: wispForLoadedSession(get().wisp, data.session),
      });
      adoptSessionModelPicker(sessionId);
      // #9427: a successful, still-owned hydrate — join the turn if one runs.
      void get().attachCurrent();
      void rehydrateWispForSession(sessionId, data.session);
    } catch (err) {
      if (!ownsSession()) return;
      set({
        error: err instanceof Error ? err.message : i18n.t('ai:workspaceChatPanel.errors.sessionLoad'),
        isLoading: false
      });
    }
  },

  flagSession: async (reason?: string) => {
    const { sessionId } = get();
    if (!sessionId) return;
    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}/flag`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        set({ error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.flag')) });
        return;
      }
      set({ isFlagged: true, flagReason: reason ?? null });
    } catch (err) {
      console.error('Failed to flag session:', err);
      set({ error: i18n.t('ai:workspaceChatPanel.errors.flag') });
    }
  },

  unflagSession: async () => {
    const { sessionId } = get();
    if (!sessionId) return;
    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}/flag`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        set({ error: extractApiError(data, i18n.t('ai:workspaceChatPanel.errors.unflag')) });
        return;
      }
      set({ isFlagged: false, flagReason: null });
    } catch (err) {
      console.error('Failed to unflag session:', err);
      set({ error: i18n.t('ai:workspaceChatPanel.errors.unflag') });
    }
  },

  loadM365Connections: async () => {
    try {
      const res = await fetchWithAuth('/ai/m365-connections');
      if (!res.ok) {
        console.error('[AI] Failed to load M365 connections: HTTP', res.status);
        return;
      }
      const data = await res.json();
      set({ m365Connections: data.data || [] });
    } catch (err) {
      console.error('[AI] Failed to load M365 connections:', err);
    }
  },

  setSelectedM365Connection: (connectionId: string | null) =>
    set({ selectedM365ConnectionId: connectionId }),

  setComposerDraft: (text: string) => set({ composerDraft: text }),

  attachCurrent: (opts) => startAttach(set, get, opts).finished,

  releaseSession: (sessionId: string) => {
    if (get().sessionId !== sessionId) return;
    // An in-flight create/load/switch/close must not rebind after this.
    claimSessionOwnership();
    ++activeStreamToken;
    // The token is only noticed after the next read() returns; cancel the
    // parked reads now so nothing lands after the release (#5684 class).
    const reader = currentSendReader;
    currentSendReader = null;
    if (reader) void reader.cancel().catch(() => undefined);
    abortCurrentAttach();
    set({ ...CLEARED_SESSION, isLoading: false, composerDraft: '' });
    // Drop the released chat's model picker state without reloading the menu
    // (that is a request); the sidebar reloads it when it next opens unbound.
    useAiModelPickerStore.getState().reset();
    get().close();
  },

  adoptSession: async (sessionId, opts) => {
    const signal = opts?.signal;
    if (signal?.aborted) return 'aborted';
    const ownsSession = claimSessionOwnership();
    const stale = () => !!signal?.aborted || !ownsSession();
    let data: {
      session?: Record<string, unknown> & {
        orgId?: string | null; pausedAt?: unknown; flaggedAt?: unknown; flagReason?: string | null;
        delegantM365ConnectionId?: string | null; lastTurnModel?: unknown;
      };
      messages?: Record<string, unknown>[];
    };
    try {
      const res = await fetchWithAuth(`/ai/sessions/${sessionId}`, signal ? { signal } : undefined);
      if (stale()) return 'aborted';
      if (res.status === 404) return 'not_found';
      if (!res.ok) return 'error';
      data = await res.json();
    } catch (err) {
      if (stale()) return 'aborted';
      console.warn('[AI] Adopting a session failed:', err);
      return 'error';
    }
    if (stale()) return 'aborted';
    if (!data.session || !isChatSessionType(data.session.type)) return 'not_found';
    if (data.session.status !== 'active') return 'closed';

    // Committed from here on: the signal no longer applies.
    if (get().sessionId !== sessionId) useAiModelPickerStore.getState().clearSelection();
    set({
      ...CLEARED_SESSION,
      sessionId,
      // An explicit pick, like switchSession: not dropped on an org mismatch,
      // but the org is recorded so a later page navigation can rebind (#5684).
      sessionOrgId: data.session.orgId ?? null,
      hydratedSessionId: sessionId,
      sessionWispGrantId: grantIdOf(data.session),
      messages: mapMessagesFromApi(data.messages || []),
      isLoading: false,
      error: null,
      errorCode: null,
      showHistory: false,
      isPaused: !!data.session.pausedAt,
      isFlagged: !!data.session.flaggedAt,
      flagReason: data.session.flagReason ?? null,
      transcriptPurgedAt: null, // adopt refuses a non-active session, and a purged one is never active
      boundM365ConnectionId: data.session.delegantM365ConnectionId ?? null,
      turnModel: (data.session.lastTurnModel ?? null) as AiTurnModel | null,
      ...topologyFieldsOf(data.session),
      composerDraft: opts?.draft ?? '',
      // #10032: as loadSession/switchSession — Wisp mode survives only for a
      // session under the same grant; a session under another grant gets its
      // header back below.
      wisp: wispForLoadedSession(get().wisp, data.session),
    });
    adoptSessionModelPicker(sessionId);
    void rehydrateWispForSession(sessionId, data.session);
    get().open();
    // An attach 404 here means the session went away between the read and the
    // attach: the loop unbinds it like loadSession's 404 path.
    const ready = await startAttach(set, get).ready;
    return ready === 'not_found' ? 'not_found' : 'ok';
  },

  resolveWispTalkFocus: (accepted) => {
    const request = get().wispTalkFocusRequest;
    set({ wispTalkFocusRequest: null });
    request?.resolve(accepted);
  },

  openPlainChatAbout: async (target) => {
    const sequence = ++wispTalkSequence;
    get().resolveWispTalkFocus(false);
    // The Wisp thread's session stays open: the Wisp tab continues it.
    unbindWisp();
    // A restored session can still be rehydrating its Wisp grant. Start an
    // explicitly plain session instead of trusting a temporarily null header.
    set({ ...CLEARED_SESSION });
    const creating = get().createSession({ orgId: target.orgId ?? undefined });
    const owner = sessionOwnerToken; // createSession claims ownership synchronously.
    await creating;
    if (sequence !== wispTalkSequence || sessionOwnerToken !== owner) return 'superseded';
    if (!get().sessionId || get().wisp) {
      const { error, errorStatus } = get();
      set({ error: null, errorCode: null, errorStatus: null });
      throw new WispTalkError('session_create_failed', error ?? i18n.t('ai:workspaceChatPanel.errors.start'), { status: errorStatus ?? undefined });
    }
    set((state) => ({
      composerDraft: talkPrefill(state.composerDraft, target),
      composerFocusRequest: state.composerFocusRequest + 1,
      showHistory: false,
    }));
    get().open();
    return 'opened';
  },

  talkToWispAbout: async (target) => {
    const sequence = ++wispTalkSequence;
    get().resolveWispTalkFocus(false);
    const initialWisp = get().wisp;
    const initialSessionId = get().sessionId;
    const initialOwner = sessionOwnerToken;
    const unchanged = () => {
      const current = get().wisp;
      return sessionOwnerToken === initialOwner && sequence === wispTalkSequence && get().sessionId === initialSessionId
        && current?.threadId === initialWisp?.threadId && current?.grantId === initialWisp?.grantId
        && current?.focusOrgId === initialWisp?.focusOrgId && current?.status === initialWisp?.status;
    };
    const reusable = isActiveGrant(initialWisp) && (!initialWisp?.scopeOrgId || initialWisp.scopeOrgId === target.orgId);
    const grant = reusable ? initialWisp : await activeThreadFor(target.orgId);
    if (!unchanged()) return 'superseded';
    if (!grant) {
      const result = await get().openPlainChatAbout(target);
      return result === 'opened' ? 'no_grant' : 'superseded';
    }
    const needsFocusSwitch = !!grant.focusOrgId && !!target.orgId && grant.focusOrgId !== target.orgId;
    if (needsFocusSwitch) {
      const { useOrgStore } = await import('./orgStore');
      if (!unchanged()) return 'superseded';
      const orgName = (id: string | null) => (useOrgStore.getState().organizations ?? []).find((org) => org.id === id)?.name
        ?? i18n.t('ai:wisp.header.scopeFallback');
      const request: WispTalkFocusRequest = {
        target, from: grant.focusOrgName ?? orgName(grant.focusOrgId), to: orgName(target.orgId), resolve: () => undefined,
      };
      const accepted = await new Promise<boolean>((resolve) => {
        request.resolve = resolve;
        set({ wispTalkFocusRequest: request });
      });
      // Unmount can resolve its own request directly; never clear a newer
      // button's confirmation while this continuation unwinds.
      if (get().wispTalkFocusRequest === request) set({ wispTalkFocusRequest: null });
      if (!unchanged()) return 'superseded';
      if (!accepted) return 'declined_focus';
      // A newly discovered grant can be focused before creating its first
      // session, avoiding a throwaway session anchored to the previous org.
      if (get().wisp?.grantId !== grant.grantId) set({ wisp: grant, ...CLEARED_SESSION });
      try {
        const result = await get().setWispFocus(target.orgId, orgName(target.orgId), { throwOnError: true });
        if (result === 'superseded') return 'superseded';
        if (result === 'failed') return 'failed';
      } catch (err) {
        if (sequence !== wispTalkSequence) return 'superseded';
        if (err instanceof WispTalkError && err.alreadyToasted) return 'failed';
        throw err;
      }
      if (sequence !== wispTalkSequence) return 'superseded';
      // A refused create can clear a dead grant. Preserve that owned failure
      // for the common error path instead of calling it a cancellation.
      if (!get().error && (get().wisp?.grantId !== grant.grantId
        || get().wisp?.threadId !== grant.threadId || get().wisp?.focusOrgId !== target.orgId)) return 'superseded';
    } else if (get().wisp?.grantId !== grant.grantId || !get().sessionId) {
      // #11672: resumes the thread's live session when there is one.
      if (!(await get().enterWispMode(grant))) return 'superseded';
    }
    if (sequence !== wispTalkSequence) return 'superseded';
    const current = get().wisp;
    if (!get().sessionId || current?.grantId !== grant.grantId || current.threadId !== grant.threadId || !isActiveGrant(current)) {
      const { error, errorStatus } = get();
      set({ error: null, errorCode: null, errorStatus: null });
      throw new WispTalkError('session_create_failed', error ?? i18n.t('ai:workspaceChatPanel.errors.start'), { status: errorStatus ?? undefined });
    }
    const sessionId = get().sessionId;
    const pinOwner = sessionOwnerToken;
    try {
      await addWispLink(grant.threadId, { kind: target.kind, id: target.id, orgId: target.orgId });
    } catch (err) {
      if (sequence !== wispTalkSequence || sessionOwnerToken !== pinOwner
        || get().sessionId !== sessionId || get().wisp?.grantId !== grant.grantId) return 'superseded';
      // Focus/session creation already succeeded. Reveal that conversation
      // even when the subsequent pin is refused.
      set({ showHistory: false });
      get().open();
      throw new WispTalkError('pin_failed', err instanceof Error ? err.message : i18n.t('ai:wisp.links.addFailed'), {
        status: err instanceof ActionError ? err.status : undefined, alreadyToasted: err instanceof ActionError,
      });
    }
    if (sequence !== wispTalkSequence || sessionOwnerToken !== pinOwner
        || get().sessionId !== sessionId || get().wisp?.grantId !== grant.grantId) return 'superseded';
    set((state) => ({
      composerDraft: talkPrefill(state.composerDraft, target),
      composerFocusRequest: state.composerFocusRequest + 1,
      showHistory: false,
    }));
    get().open();
    return 'opened';
  },

  enterWispMode: async (w, alsoResume) => {
    // The plain chat that was open stays in history (not closed — it is not
    // the thread's). Claimed synchronously, so a pick or create started after
    // this call supersedes it even while the resume check is in flight.
    let owns = claimSessionOwnership();
    set({ wisp: w, ...CLEARED_SESSION, isLoading: true, error: null, errorCode: null, errorStatus: null });
    // #11672: a Wisp thread is one conversation. Opening the pane on another
    // page (or "Talk to Wisp" there) continues the thread's live session; a
    // second session beside it would hold none of the conversation on screen,
    // and /wisp would then resume that one. Page context still rides each
    // turn, so the page the pane sits on is not baked into the session.
    // The thread's last session as the caller read it wins: another window may
    // have moved the thread on. The session this pane left without closing is
    // the fallback for a read from before that session existed. `alsoResume` is
    // a second one the caller knows of, tried when the first is not live.
    const left = get().wispTabResume;
    const candidates = [w.lastSessionId, alsoResume, left?.grantId === w.grantId ? left.sessionId : null]
      .filter((id, i, all): id is string => !!id && all.indexOf(id) === i);
    for (const resumeId of candidates) {
      const resumable = await isResumableWispSession(resumeId, w.grantId);
      if (!owns()) return false;
      if (resumable) {
        const switching = get().switchSession(resumeId);
        owns = ownershipAsOfNow(); // switchSession claimed synchronously.
        await switching;
        if (!owns()) return false;
        const after = get();
        if (after.sessionId === resumeId && after.wisp?.grantId === w.grantId) return true;
        // The load failed, or the read raced a close or a grant change: start
        // a fresh session. Say so — the create clears the load's error.
        console.warn('[AiStore] could not resume the Wisp thread\'s live session; starting a new one', {
          sessionId: resumeId, boundSessionId: after.sessionId, error: after.error,
        });
        set({ wisp: w, ...CLEARED_SESSION });
        break;
      }
    }
    const creating = get().createSession({ wispGrantId: w.grantId, orgId: wispSessionOrgId(w) ?? undefined });
    owns = ownershipAsOfNow(); // createSession claimed synchronously.
    await creating;
    return owns();
  },

  setWispFocus: async (orgId, orgName, opts) => {
    const w = get().wisp;
    if (!w) return 'superseded';
    const focusOwner = sessionOwnerToken;
    const errorFallback = i18n.t('ai:wisp.toast.focusFailed');
    let focus: { focusOrgId: string | null; focusOrgName: string | null };
    try {
      const body = await runAction<{ data?: { focusOrgId?: string | null; focusOrgName?: string | null } }>({
        request: () => fetchWithAuth(`/wisp/thread/${w.threadId}/focus`, { method: 'PATCH', body: JSON.stringify({ orgId }) }),
        errorFallback,
        successMessage: (res) => {
          const name = res?.data?.focusOrgName ?? orgName;
          return orgId ? i18n.t('ai:wisp.toast.focusSet', { org: name ?? '' }) : i18n.t('ai:wisp.toast.focusCleared');
        },
      });
      // The server's answer wins; an older body without `data` keeps what was asked for.
      focus = {
        focusOrgId: body?.data?.focusOrgId !== undefined ? body.data.focusOrgId : orgId,
        focusOrgName: body?.data?.focusOrgName !== undefined ? body.data.focusOrgName : orgName,
      };
    } catch (err) {
      if (sessionOwnerToken !== focusOwner) return 'superseded';
      handleActionError(err, errorFallback);
      if (opts?.throwOnError) throw new WispTalkError('focus_failed', err instanceof Error ? err.message : errorFallback, {
        status: err instanceof ActionError ? err.status : undefined, alreadyToasted: true,
      });
      return 'failed';
    }
    const live = get().wisp;
    if (sessionOwnerToken !== focusOwner || !live || live.threadId !== w.threadId || live.grantId !== w.grantId) return 'superseded';
    set({ wisp: { ...live, ...focus } });
    // Switching focus is a chat action on the same thread, not a new thread
    // (spec §6.1): close the current session so its summary lands on the
    // thread, then anchor the next turn's session to the new focus.
    if (get().sessionId) {
      const closing = get().closeSession();
      const closeOwner = sessionOwnerToken;
      await closing;
      if (sessionOwnerToken !== closeOwner) return 'superseded';
    }
    set({ ...CLEARED_SESSION });
    const creating = get().createSession({ wispGrantId: w.grantId, orgId: focus.focusOrgId ?? live.scopeOrgId ?? undefined });
    const createOwner = sessionOwnerToken;
    await creating;
    return sessionOwnerToken === createOwner ? 'focused' : 'superseded';
  },

  updateWisp: (patch) => set((s) => (s.wisp ? { wisp: { ...s.wisp, ...patch } } : {})),

  exitWispMode: async () => {
    // Best-effort close: a session left open idles out and the server
    // finalizes its thread summary on expiry, so a failed close is not
    // surfaced over the plain chat the user is returning to.
    if (get().sessionId) await get().closeSession();
    set({ wisp: null, ...CLEARED_SESSION, error: null, errorCode: null });
  },

  selectPanelTab: async (tab, grant) => {
    // A "Talk to Wisp" still in flight must not rebind the store afterwards.
    ++wispTalkSequence;
    get().resolveWispTalkFocus(false);
    set({ panelTab: tab, showHistory: false });
    if (tab === 'session') {
      await leaveWispForSessionTab();
      return;
    }
    if (!grant || get().wisp?.grantId === grant.grantId) return;
    await get().enterWispMode(grant);
  },
    }),
    {
      name: 'breeze-ai-chat',
      // On the Breeze AI tab, a Wisp thread bound to the store (a Wisp page,
      // "Talk to Wisp") is not the panel's conversation: a reload comes back
      // to the tab's own session. Its org is read again when it loads.
      partialize: (state) => {
        const awayFromSessionTab = state.panelTab === 'session' && state.wisp !== null;
        return {
          sessionId: awayFromSessionTab ? state.plainTabSessionId : state.sessionId,
          sessionOrgId: awayFromSessionTab ? null : state.sessionOrgId,
          panelTab: state.panelTab,
          plainTabSessionId: state.plainTabSessionId,
        };
      },
    }
  )
);

registerDockTool('ai', { close: () => useAiStore.getState().close() });

/** Claim the shared dock and mark this conversation’s notifications as read. */
function revealPane(): void {
  claimDock('ai');
  closeSidebarNotifications(useAiStore.getState().sessionId);
  useAiStore.setState({ isOpen: true });
}

/**
 * Take the store off its Wisp thread without closing the session: the Wisp
 * tab, "Talk to Wisp" and the Wisp pages continue it (#11672), and a session
 * left open idles out with its summary written by the server.
 */
function unbindWisp(): void {
  const { wisp, sessionId } = useAiStore.getState();
  if (!wisp) return;
  claimSessionOwnership();
  resetModelPicker();
  useAiStore.setState({
    wisp: null, ...CLEARED_SESSION, isLoading: false, error: null, errorCode: null, errorStatus: null,
    wispTabResume: sessionId ? { grantId: wisp.grantId, sessionId } : null,
  });
}

/** Leave Wisp for the Breeze AI tab's own conversation; an empty tab when it has none, or it is gone. */
async function leaveWispForSessionTab(): Promise<void> {
  if (!useAiStore.getState().wisp) return;
  unbindWisp();
  const plainId = useAiStore.getState().plainTabSessionId;
  if (!plainId) return;
  // loadSession, not switchSession: this is a restore, not a pick. It binds
  // only a session that is still active, and drops one that belongs to another
  // organization than the page the pane now sits on (#5684).
  const loading = useAiStore.getState().loadSession(plainId);
  const owns = ownershipAsOfNow(); // loadSession claimed synchronously.
  await loading;
  if (!owns() || useAiStore.getState().sessionId === plainId) return;
  // Either way an empty tab, not a load error. Closed, gone or another
  // organization's: forget it. A read that failed (loadSession reports only
  // that as an error) says nothing about the session: keep it for the next visit.
  const unreadable = useAiStore.getState().error !== null;
  useAiStore.setState({
    ...(unreadable ? {} : { plainTabSessionId: null }),
    error: null, errorCode: null, errorStatus: null,
  });
}

/**
 * The header button, the shortcut and the command palette open the pane on
 * the tab the user picked. On the Breeze AI tab, a Wisp thread a page (or an
 * earlier "Talk to Wisp") left bound to this shared store is not what they
 * asked to see: opening the pane on a device must never be Wisp unasked.
 * `open()` does not do this: its callers have just bound the session to show.
 */
function reassertSessionTab(): Promise<void> {
  const state = useAiStore.getState();
  // A bind in flight (a Wisp page opening its thread, "Talk to Wisp") is left
  // to finish: unbinding under it would fail that page's load.
  if (!state.wisp || state.panelTab !== 'session' || state.isLoading) return Promise.resolve();
  return leaveWispForSessionTab();
}

// The Breeze AI tab's conversation is whatever direct session the pane last
// held. Tracked here, at the one place every bind passes through, so no path
// into Wisp (the tab, "Talk to Wisp" and its focus switch, a Wisp page, a
// History pick, an adopt) can forget it. A session counts once it is loaded
// (`hydratedSessionId`): a persisted id not read yet may be a Wisp session.
useAiStore.subscribe((state, prev) => {
  if (state.wisp) return;
  const directSessionId = state.sessionId !== null && state.hydratedSessionId === state.sessionId
    && state.sessionWispGrantId === null && state.topologySiteId === null ? state.sessionId : null;
  if (directSessionId) {
    if (state.plainTabSessionId !== directSessionId) useAiStore.setState({ plainTabSessionId: directSessionId });
    return;
  }
  // The remembered session left the pane with nothing taking its place
  // (closed by "+", gone, dropped for another organization's page): forget it.
  if (!prev.wisp && state.sessionId === null && prev.sessionId !== null && prev.sessionId === state.plainTabSessionId) {
    useAiStore.setState({ plainTabSessionId: null });
  }
});

// #9427: once the bound session changes (a committed rebind, a release, the
// #5684 org-mismatch drop), the attach that followed the old one stops now —
// its reader is cancelled instead of waiting for its next frame.
useAiStore.subscribe((state) => {
  if (currentAttach && currentAttach.sessionId !== state.sessionId) abortCurrentAttach();
});

// #9840 lab row F1: sign-out navigates to /login without a page load, so this
// store keeps its memory. Removing `breeze-ai-chat` from storage is not enough:
// the next persist write would put the old session back, and the next person
// to sign in on this browser would see the previous user's conversation,
// rendered from memory. Reset to the initial state here, before auth.ts clears
// storage, and stop anything still streaming into the old session.
registerLogoutHook(() => {
  ++wispTalkSequence;
  useAiStore.getState().resolveWispTalkFocus(false);
  claimSessionOwnership();
  ++activeStreamToken;
  const reader = currentSendReader;
  currentSendReader = null;
  if (reader) void reader.cancel().catch(() => undefined);
  abortCurrentAttach();
  useAiModelPickerStore.getState().reset();
  useAiStore.setState(useAiStore.getInitialState(), true);
  // The reset closes the panel without close(): let go of its dock claim too.
  releaseDock('ai');
});
