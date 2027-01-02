import { useState, useEffect, useRef } from "react";
import {
  ShieldAlert,
  Check,
  X,
  Clock,
  Monitor,
  Hourglass,
  Fingerprint,
} from "lucide-react";
import { cn, widthPercentClass } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import {
  CeremonyError,
  decideIntentApproval,
  FRESH_APPROVER_FACTOR_TOOLS,
  isTargetRemovedRefusal,
} from "@/lib/intentApprovals";
import { ActionError } from "@/lib/runAction";
import { navigateTo } from "@/lib/navigation";
import { useRunContextLabel } from "../common/RunContext";
import ScriptProposalApprovalCard from "./ScriptProposalApprovalCard";
import ApprovalContentPreview from "./ApprovalContentPreview";
import ApprovalParameters from "./ApprovalParameters";
import ApprovalAskReason from "./ApprovalAskReason";
import ApprovalDeviceList from "../approvals/ApprovalDeviceList";
import type { AiApprovalAskReason, AiApprovalDeviceList, AiApprovalOutcome, AiApprovalScope, AiApprovalTicketContext, AiScriptRunContext, AiStandingInstructionConflict } from "@breeze/shared";
import { useStableT } from '@/lib/i18n/useStableT';
import { approvalsPageHref, type ChatApprovalPolicyRefusal } from '@/lib/chatToolApproval';
import { ApprovalReauthEntry } from "../approvals/ApprovalReauthField";
import { useApprovalReauth } from "../approvals/useApprovalReauth";
import { approvalReauthModes } from "@/lib/approvalReauth";
import { useAuthStore } from "@/stores/auth";
import { claimSamePageHashClick } from "@/lib/samePageHashClick";

// Fallback only: the product default (also `AI_APPROVAL_TIMEOUT_DEFAULT_MINUTES`
// in @breeze/shared) for an approval card whose server didn't send
// `approvalWindowMs` yet (#6475 — older API build). Plan approvals use their
// own separate 10-min timeout.
const AUTO_DENY_MS = 5 * 60 * 1000;

interface ActiveSessionInfo {
  username: string;
  activityState?: string;
  idleMinutes?: number;
  sessionType: string;
}

interface DeviceContext {
  hostname: string;
  displayName?: string;
  status: string;
  lastSeenAt?: string;
  activeSessions?: ActiveSessionInfo[];
}

interface AiApprovalDialogProps {
  toolName: string;
  description: string;
  input: Record<string, unknown>;
  deviceContext?: DeviceContext;
  /**
   * #11674: the ticket a manage_tickets call acts on, resolved server-side.
   * With the call's own input it lets the card show the ticket number and
   * subject, who a public reply emails, and the reply itself.
   */
  ticketContext?: AiApprovalTicketContext;
  /**
   * #14795: the devices an assistant software removal is pinned to, named by
   * the server under the viewer's access (the rest counted), so the card lists
   * them instead of leaving only raw ids in the collapsed parameters.
   */
  deviceList?: AiApprovalDeviceList;
  onApprove: () => void;
  onReject: () => void;
  /**
   * True for Tier-3 durable action-intents (spec §6.1), decided on
   * action_intents via the approvals decide API — never via the legacy
   * sessions-approve endpoint (whole-branch review CRITICAL-3). When the
   * requester is NOT an eligible approver (multi-approver org), this card
   * shows a waiting state only. When the server fanned the approval row out
   * to the requester (sole-operator branch), selfApprovalRequestId is set
   * and the card offers an inline self-approve. Whether that runs a WebAuthn
   * ceremony (Touch ID / Windows Hello) + proof POST depends on
   * `approvalScope`: four_eyes always does, satisfying — not bypassing — the
   * decide handler's assurance-level >= 3 gate; supervised does not, because
   * that gate no longer applies to it (#5600).
   */
  intentBacked?: boolean;
  /** The viewer's own fanned-out approval row (sole-operator case). */
  selfApprovalRequestId?: string;
  /**
   * The intent's server-classified approval scope (#5600). `'supervised'` means
   * this self-approve IS the whole authorization and the server no longer
   * requires an L3 WebAuthn proof for it, so the decide helper skips the
   * ceremony (retrying with it only if an enforcing partner policy answers
   * `step_up_required`). `'four_eyes'` — and an absent scope, e.g. an older
   * server — keeps the always-ceremony behaviour.
   */
  approvalScope?: AiApprovalScope;
  /**
   * The intent's real server-side expiry (ISO). When present, the countdown is
   * anchored to it rather than a mount-relative constant — so the card cannot
   * silently disagree with the server's actual deadline (CHAT_EXPIRY_MS).
   * Absent on the legacy (non-intent) path, which keeps the mount-relative
   * AUTO_DENY_MS behavior.
   */
  intentExpiresAt?: string;
  /**
   * #6475 — the org's configured interactive-approval window (5-60 min,
   * `resolveAiApprovalTimeout`), sent on every approval card. Replaces
   * AUTO_DENY_MS as the countdown/progress-bar denominator when present, so
   * an org that raised its timeout to 30 minutes actually sees 30 minutes
   * here instead of the hard-coded 5. Falls back to AUTO_DENY_MS for an
   * older API build that doesn't send it yet.
   */
  approvalWindowMs?: number;
  /**
   * #6475 — this specific wait's real server-side deadline (ISO), sent on
   * the legacy (non-intent) approval path — the non-intent twin of
   * `intentExpiresAt`. `intentExpiresAt` wins when both are present (it
   * never coexists with this in practice, since a card is either
   * intent-backed or legacy, but the precedence is explicit rather than
   * accidental).
   */
  approvalExpiresAt?: string;
  /**
   * #4888 — the run context a script launch will execute in, resolved
   * server-side (assistant override, else the script's saved default).
   * Rendered as its own always-visible row rather than left inside the
   * collapsed parameter JSON: an assistant choosing SYSTEM for a script whose
   * saved default is the logged-in user is a privilege escalation, and the
   * person approving it is the one control that stands between the model's
   * choice and a machine-level run. Absent for every non-script tool.
   */
  scriptRunContext?: AiScriptRunContext | null;
  /** W06: the call conflicts with a remembered standing instruction; shown as a red banner above the description. */
  standingInstructionConflict?: AiStandingInstructionConflict;
  /** #11990: why a person is asked, decided by the server; shown as one line under the description. */
  askReason?: AiApprovalAskReason;
  /** Called after a successful inline decide so the parent clears pendingApproval. */
  onIntentDecided?: () => void;
  /**
   * #9431: the server says this card's wait already ended — decided here or
   * anywhere else (another window, Approvals, mobile), timed out, or settled.
   * The card then says how it ended, stops its countdown (no client auto-deny)
   * and offers nothing to click.
   */
  resolution?: AiApprovalOutcome;
  /**
   * The approval-security policy refused an approve from this card. The
   * request is still pending; the card says so and links to it on the
   * Approvals page, where the verification the policy asks for is available.
   */
  policyRefusal?: ChatApprovalPolicyRefusal;
  /**
   * Prefix for the decision controls' `data-testid`s
   * (`<prefix>-approve` / `-deny` / `-error`). Defaults to `ai-approval`; the
   * topology Explain panel embeds this same card as `topology-proposal`.
   */
  testIdPrefix?: string;
}

/**
 * The run-context row. Deliberately NOT collapsible and NOT part of the
 * parameter blob — an approver skimming the card must see the privilege level
 * without expanding anything. The override case gets the louder styling
 * because "the assistant asked for SYSTEM even though this script normally
 * runs as the user" is the sentence the whole feature exists to put in front
 * of a human.
 */
export function RunContextRow({ ctx }: { ctx: AiScriptRunContext }) {
  const { t } = useTranslation("ai");
  const runContextLabel = useRunContextLabel();
  const label = runContextLabel(ctx.effectiveRunAs, ctx.targetSessionId);
  const overriddenDefault =
    ctx.chosenByAssistant && ctx.scriptDefaultRunAs != null
      && ctx.scriptDefaultRunAs !== ctx.effectiveRunAs
      ? ctx.scriptDefaultRunAs
      : null;

  return (
    <div
      data-testid="approval-run-context"
      className={cn(
        "mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2.5 py-1.5 text-xs",
        overriddenDefault
          ? "border-amber-500/50 bg-amber-500/10 text-amber-800 dark:text-amber-300"
          : "border-border bg-muted/40 text-gray-700 dark:text-gray-300",
      )}
    >
      <ShieldAlert className="h-3.5 w-3.5 shrink-0 opacity-70" />
      <span className="opacity-70">{t("aiApprovalDialog.runContextLabel")}</span>
      <span className="font-semibold">{label}</span>
      <span className="opacity-70">
        {overriddenDefault
          ? t("aiApprovalDialog.runContextOverrides", {
              context: runContextLabel(overriddenDefault),
            })
          : ctx.chosenByAssistant
            ? t("aiApprovalDialog.runContextChosenByAssistant")
            : t("aiApprovalDialog.runContextScriptDefault")}
      </span>
    </div>
  );
}

function formatIdle(minutes: number, justNow: string): string {
  if (minutes < 1) return justNow;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function formatDeviceIdle(lastSeenAt: string | undefined): string | null {
  if (!lastSeenAt) return null;
  const diffMs = Date.now() - new Date(lastSeenAt).getTime();
  if (diffMs < 60_000) return null;
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function UserSessionBadge({ session }: { session: ActiveSessionInfo }) {
  const { t } = useTranslation("ai");
  const state = session.activityState ?? "unknown";
  const isActive = state === "active";
  const idleText =
    !isActive && session.idleMinutes != null && session.idleMinutes > 0
      ? t("aiApprovalDialog.idleFor", {
          duration: formatIdle(
            session.idleMinutes,
            t("aiApprovalDialog.justNow"),
          ),
        })
      : null;

  const stateColors: Record<string, string> = {
    active: "text-green-400",
    idle: "text-yellow-400",
    locked: "text-amber-400",
    away: "text-gray-400",
    disconnected: "text-gray-500",
  };

  const stateLabel =
    idleText ??
    t(/* i18n-dynamic */ `aiApprovalDialog.sessionStates.${state}`, { defaultValue: state });

  return (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <span className="text-gray-300">{session.username}</span>
      {session.sessionType !== "console" && (
        <span className="text-gray-600 uppercase text-[10px]">
          {session.sessionType}
        </span>
      )}
      <span className={stateColors[state] ?? "text-gray-500"}>
        {stateLabel}
      </span>
    </span>
  );
}

function DeviceBadge({ ctx }: { ctx: DeviceContext }) {
  const { t } = useTranslation("ai");
  const name = ctx.displayName || ctx.hostname;
  const isOnline = ctx.status === "online";
  const sessions = ctx.activeSessions ?? [];
  const deviceIdleText = !isOnline ? formatDeviceIdle(ctx.lastSeenAt) : null;

  return (
    <div className="mt-2 rounded-md bg-gray-100/60 px-2.5 py-1.5 text-xs dark:bg-gray-800/60">
      <div className="flex items-center gap-2">
        <Monitor className="h-3.5 w-3.5 text-gray-400 shrink-0" />
        <span className="font-medium text-gray-900 truncate dark:text-gray-200">
          {name}
        </span>
        <span className="text-gray-600">&middot;</span>
        <span className={isOnline ? "text-green-400" : "text-gray-500"}>
          {isOnline
            ? t("common:states.online")
            : deviceIdleText
              ? t("aiApprovalDialog.offlineFor", { duration: deviceIdleText })
              : t("common:states.offline")}
        </span>
      </div>
      {sessions.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 pl-5.5">
          {sessions.map((s, i) => (
            <UserSessionBadge key={i} session={s} />
          ))}
        </div>
      )}
    </div>
  );
}

export default function AiApprovalDialog({
  toolName,
  description,
  input,
  deviceContext,
  ticketContext,
  deviceList,
  onApprove,
  onReject,
  intentBacked,
  selfApprovalRequestId,
  approvalScope,
  intentExpiresAt,
  approvalWindowMs,
  approvalExpiresAt,
  scriptRunContext,
  standingInstructionConflict,
  askReason,
  onIntentDecided,
  resolution,
  policyRefusal,
  testIdPrefix = "ai-approval",
}: AiApprovalDialogProps) {
  const { t } = useTranslation("ai");
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // #6475: the org's configured window replaces the hard-coded 5 minutes when
  // the server sends one; an older API build that doesn't send it yet keeps
  // the AUTO_DENY_MS fallback.
  const windowMs = approvalWindowMs ?? AUTO_DENY_MS;
  // Seed from the real deadline when we have one (intent-backed, then legacy
  // non-intent), clamped to windowMs so the progress bar (denominator
  // windowMs) can't exceed 100%. Falls back to the window itself when no
  // server deadline was sent at all.
  const [remainingMs, setRemainingMs] = useState(() => {
    const deadlineIso = intentExpiresAt ?? approvalExpiresAt;
    return deadlineIso
      ? Math.max(0, Math.min(windowMs, new Date(deadlineIso).getTime() - Date.now()))
      : windowMs;
  });
  const [intentDecideState, setIntentDecideState] = useState<
    "idle" | "deciding" | "needs_device" | "decided" | "unavailable"
  >("idle");
  const [decidedAs, setDecidedAs] = useState<"approve" | "deny" | null>(null);
  const [intentError, setIntentError] = useState<string | null>(null);
  // #13279: the critical (L4) re-auth, asked for once the server answers an
  // approve with `reauth_required` (this card is not told the risk tier).
  const reauth = useApprovalReauth();
  // An account with neither a password nor an authenticator is not asked to confirm with one.
  const canConfirm = approvalReauthModes(useAuthStore((state) => state.user)).length > 0;

  const canSelfDecide = Boolean(intentBacked && selfApprovalRequestId);
  // #9534: whether Approve runs a WebAuthn ceremony up front — the same rule
  // decideIntentApproval applies. A supervised approve goes proofless (#5600),
  // so its button must not promise a verification ("Verify & Approve" + a
  // fingerprint) that never happens. If an enforcing partner policy then
  // demands a step-up, the OS passkey prompt explains itself.
  const verifiesOnApprove =
    approvalScope !== "supervised" || FRESH_APPROVER_FACTOR_TOOLS.has(toolName);
  // The card is only passive (no time signal, nothing to act on) in the
  // four-eyes case. The sole-operator card is actionable and its intent still
  // expires after CHAT_EXPIRY_MS, so it gets the countdown too.
  // #9431: a card decided elsewhere has no deadline left to count down.
  const showCountdown = (!intentBacked || canSelfDecide) && !resolution;

  // Read inside the interval callback without listing the state in the
  // effect's deps — doing so would restart the timer (and reset `start`) on
  // every decide-state transition.
  const decideStateRef = useRef(intentDecideState);
  useEffect(() => {
    decideStateRef.current = intentDecideState;
  }, [intentDecideState]);

  // #13279: a card that can no longer be approved here (decided, unusable,
  // no approver device, or ended elsewhere) drops any typed re-auth — the
  // field is gone, so the secret must not stay in memory behind it.
  const { forget: forgetReauth } = reauth;
  const approveClosed =
    Boolean(resolution) ||
    intentDecideState === "decided" ||
    intentDecideState === "unavailable" ||
    intentDecideState === "needs_device";
  useEffect(() => {
    if (approveClosed && selfApprovalRequestId) forgetReauth(selfApprovalRequestId);
    // `forgetReauth` is a fresh closure each render; the closed state is the input.
  }, [approveClosed, selfApprovalRequestId]);

  // An answer that asks for the password or a code takes the person to its field
  // once it is drawn, unless they went on to another control meanwhile. As on the
  // card of a run (`AiRunCard`). Approve is disabled while it waits, which drops
  // its focus to the page.
  const cardRef = useRef<HTMLDivElement>(null);
  const fieldWantedFrom = useRef<Element | null>(null);
  const focusReauthField = (from: Element | null) => {
    if (document.activeElement !== from && document.activeElement !== document.body) return;
    cardRef.current?.querySelector<HTMLElement>(`[id="approval-reauth-input-${selfApprovalRequestId}"]`)?.focus();
  };
  useEffect(() => {
    if (intentDecideState !== "idle" || !fieldWantedFrom.current) return;
    focusReauthField(fieldWantedFrom.current);
    fieldWantedFrom.current = null;
  }, [intentDecideState]);

  const handleIntentDecision = async (
    decision: "approve" | "deny",
    opts?: { acknowledgedPatterns?: string[] },
  ) => {
    // Deny must stay reachable from `needs_device` (it needs no WebAuthn
    // proof — the helper skips the ceremony and the server's L3 gate only
    // guards `approved`). Only an in-flight or already-settled decision
    // blocks a new one.
    if (!selfApprovalRequestId) return;
    if (
      intentDecideState === "deciding" ||
      intentDecideState === "decided" ||
      intentDecideState === "unavailable"
    )
      return;
    if (decision === "approve" && intentDecideState === "needs_device") return;
    const approvalId = selfApprovalRequestId;
    // #13279: once the server has asked for the critical re-auth, an approve
    // waits for it (the proposal card's own Approve cannot be disabled).
    if (decision === "approve" && !reauth.ready(approvalId)) {
      setIntentError(reauth.message("reauthRequired"));
      focusReauthField(document.activeElement);
      return;
    }
    const priorState = intentDecideState;
    const pressed = document.activeElement;
    setIntentDecideState("deciding");
    setIntentError(null);
    // Taken (and cleared) for this one approve; a deny never carries it.
    const secret = decision === "approve" ? reauth.take(approvalId) : undefined;
    let secretSent = false;
    // Topology M4-D3: a fresh-factor tool's APPROVE must carry a WebAuthn
    // assertion made for this decision (no proofless attempt, no reused grant).
    const freshFactor = decision === "approve" && FRESH_APPROVER_FACTOR_TOOLS.has(toolName);
    const decideOpts = {
      ...(opts?.acknowledgedPatterns ? { acknowledgedPatterns: opts.acknowledgedPatterns } : {}),
      ...(freshFactor ? { freshFactor: true } : {}),
      ...(decision === "approve" ? reauth.decideOpts(secret, () => { secretSent = true; }) : {}),
    };
    try {
      const outcome = await decideIntentApproval(
        selfApprovalRequestId,
        decision,
        undefined,
        approvalScope,
        // Every approve passes options (at least its `reauth_required`
        // copy); a deny passes none, so it keeps its original 4 arguments.
        ...(Object.keys(decideOpts).length ? [decideOpts] : []),
      );
      if (outcome === "needs_device") {
        // Approve is gone in this state; the effect above drops the secret.
        setIntentDecideState("needs_device");
        return;
      }
      // The server wants a FRESH hardware-backed assertion for this approval
      // (e.g. a synced passkey or a reused grant fell short). Retryable: keep
      // Approve on screen for another scan.
      if (outcome === "fresh_factor_required") {
        reauth.keepUnsent(approvalId, secret, secretSent);
        setIntentError(t("aiApprovalDialog.freshFactorRequired"));
        setIntentDecideState("idle");
        return;
      }
      // The org gained another eligible approver since this intent was created
      // (#2685), so the viewer may no longer decide their own request — an
      // outcome no retry can change. Settle into the same terminal `unavailable`
      // presentation a 409/410 produces so no button is left offering an action
      // guaranteed to fail. Deliberately does NOT call onIntentDecided: unlike
      // 409/410 the intent is still pending — it now waits on somebody else —
      // and clearing it would unmount the card before this line is read.
      if (outcome === "not_sole_approver") {
        reauth.forget(approvalId);
        setIntentError(t("aiApprovalDialog.notSoleApprover"));
        setIntentDecideState("unavailable");
        return;
      }
      // The server refused to apply the approve and denied the request
      // (already toasted as an error with the reason). Terminal, and never
      // shown as "approved".
      if (outcome === "refused") {
        reauth.forget(approvalId);
        setIntentError(t("aiApprovalDialog.refusedToast"));
        setIntentDecideState("unavailable");
        onIntentDecided?.();
        return;
      }
      // Terminal: the parent normally unmounts this card via onIntentDecided,
      // but don't depend on that — settle into a decided state so the button
      // never sits frozen on "Waiting for verification…" if the clear lags.
      // Still non-idle, so the double-submit guard above holds.
      reauth.forget(approvalId);
      setDecidedAs(decision);
      setIntentDecideState("decided");
      onIntentDecided?.();
    } catch (err) {
      // 409 (already decided elsewhere / content changed) and 410 (expired) are
      // TERMINAL for this row. Falling back to `idle` would re-offer a button
      // whose only possible outcome is another WebAuthn prompt followed by the
      // same rejection. The server overloads 409 for two distinct reasons, so
      // discriminate on the token: `digest_mismatch` is a tamper tripwire (the
      // action's arguments changed after fan-out, approvals.ts) — surfacing that
      // as the benign "already decided" would hide a security-relevant refusal.
      if (err instanceof ActionError && (err.status === 409 || err.status === 410)) {
        const token = (err.body as { error?: unknown } | null | undefined)?.error;
        // Checked first: the 409 a row the expiry reaper closed answers names
        // the same reason as the 410 before it.
        if (isTargetRemovedRefusal(err.body))
          setIntentError(t("approvals:errors.targetRemoved"));
        else if (err.status === 410) setIntentError(t("aiApprovalDialog.expired"));
        else if (token === "digest_mismatch")
          setIntentError(t("aiApprovalDialog.contentChanged"));
        else setIntentError(t("aiApprovalDialog.alreadyDecided"));
        reauth.forget(approvalId);
        setIntentDecideState("unavailable");
        onIntentDecided?.();
        return;
      }
      // #13279: the critical re-auth's own failures — asked for, or the
      // password/code refused, throttled or uncheckable — in the inbox's copy.
      // Retryable: the card stays on its field with the secret cleared (put
      // back only when no POST carried it).
      const reauthKind = reauth.failure(approvalId, err, secret, secretSent);
      if (reauthKind) {
        setIntentError(reauth.message(reauthKind));
        fieldWantedFrom.current = pressed;
        setIntentDecideState("idle");
        return;
      }
      // Never surface err.message: a failed WebAuthn ceremony throws a
      // browser/library-authored (untranslated) error, and server rejections
      // were already toasted by runAction. Show a localized line instead.
      // Discriminate on WHERE it failed (CeremonyError ⇒ nothing was POSTed),
      // not on the error class — @simplewebauthn wraps a user-cancelled prompt
      // in a plain `WebAuthnError extends Error`, never a DOMException.
      setIntentError(
        err instanceof CeremonyError
          ? t("aiApprovalDialog.verificationFailed")
          : t("aiApprovalDialog.decideFailed"),
      );
      // Restore the pre-attempt state: a failed deny from `needs_device` must
      // not fall back to `idle`, which would re-offer an Approve button that
      // cannot succeed (no registered authenticator).
      setIntentDecideState(priorState === "needs_device" ? "needs_device" : "idle");
    }
  };

  // Four-eyes intent-backed cards are passive — somebody else decides them on
  // the /approvals surface, so there is no deadline worth showing here. The
  // sole-operator card DOES get the countdown: the underlying intent expires
  // after CHAT_EXPIRY_MS and without a timer the user only learns that by
  // completing a Touch ID prompt and collecting a 410.
  //
  // onReject() stays suppressed for EVERY intent-backed card at zero: the
  // client-side auto-deny is a legacy-Tier-2 mechanism and firing it against a
  // durable intent would just POST a self-approval-shaped request the backend
  // correctly refuses. The self-approve card instead settles into the same
  // terminal "expired" presentation a server 410 produces.
  useEffect(() => {
    if (intentBacked && !canSelfDecide) return;
    // #9431: already decided — never fire the client auto-deny against it.
    if (resolution) return;
    // Anchor to the real server-side expiry when we have one (intent-backed,
    // then legacy non-intent's approvalExpiresAt), so the countdown matches
    // the deadline the server will actually enforce. With neither, count down
    // the mount-relative window (org-configured, or AUTO_DENY_MS fallback).
    const deadlineIso = intentExpiresAt ?? approvalExpiresAt;
    const deadline = deadlineIso ? new Date(deadlineIso).getTime() : Date.now() + windowMs;
    const interval = setInterval(() => {
      // Card already settled (decided / unavailable — via the decide handler's
      // not_sole_approver or a server 409/410) — stop ticking so the countdown
      // doesn't keep counting down beneath a terminal message.
      if (
        decideStateRef.current === "decided" ||
        decideStateRef.current === "unavailable"
      ) {
        clearInterval(interval);
        return;
      }
      const remaining = Math.min(windowMs, deadline - Date.now());
      if (remaining <= 0) {
        clearInterval(interval);
        setRemainingMs(0);
        if (!intentBacked) {
          onReject();
          return;
        }
        // Don't clobber an in-flight ceremony or an already-settled row — the
        // server's own 409/410 is authoritative for those.
        if (
          decideStateRef.current === "idle" ||
          decideStateRef.current === "needs_device"
        ) {
          setIntentError(stableT("aiApprovalDialog.expired"));
          setIntentDecideState("unavailable");
        }
      } else {
        setRemainingMs(remaining);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [onReject, intentBacked, canSelfDecide, stableT, intentExpiresAt, approvalExpiresAt, windowMs, resolution]);

  const minutes = Math.floor(remainingMs / 60000);
  const seconds = Math.floor((remainingMs % 60000) / 1000);
  const countdown = `${minutes}:${seconds.toString().padStart(2, "0")}`;
  const progressPct = (remainingMs / windowMs) * 100;

  // W03 (#5612): a proposal-backed run_script carries only a proposal id and
  // a device list in `input` — spec §2.1 names that raw JSON dump as the
  // defect being fixed, since the approver never sees the code or the
  // reviewer's findings that way. The card REPLACES the dump, it never sits
  // above it.
  const proposalId = typeof input.proposalId === "string" ? input.proposalId : null;
  // A four-eyes card whose viewer is NOT the fanned-out approver has no way to
  // act on it here (handleIntentDecision no-ops without selfApprovalRequestId)
  // — force the card read-only rather than trust the DTO's own `canDecide`,
  // which reflects role/permission only, not "is this the approval row fanned
  // out to you". Someone else decides it on the /approvals surface instead.
  const proposalReadOnly = (Boolean(intentBacked) && !canSelfDecide) || Boolean(resolution);

  const isUrgent = showCountdown && remainingMs < 30_000;

  return (
    <div
      ref={cardRef}
      role="alertdialog"
      aria-label={t("aiApprovalDialog.ariaLabel", { toolName })}
      className="my-2 rounded-lg border border-amber-600/50 bg-amber-100/30 p-3 dark:bg-amber-950/30"
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          {/* Four-eyes intents wait on somebody else (hourglass). When the
              viewer is the sole eligible approver the card is actionable, so
              it must not read "waiting" above the user's own buttons. */}
          {intentBacked && !canSelfDecide ? (
            <Hourglass className="h-4 w-4 text-amber-400" />
          ) : (
            <ShieldAlert className="h-4 w-4 text-amber-400" />
          )}
          <span className="text-sm font-medium text-amber-700 dark:text-amber-300">
            {canSelfDecide
              ? t("aiApprovalDialog.selfApproveTitle")
              : intentBacked
                ? t("aiApprovalDialog.pendingApproverTitle")
                : t("aiApprovalDialog.title")}
          </span>
        </div>
        {showCountdown && (
          <div
            className="flex items-center gap-1.5 text-xs text-gray-500"
            role="timer"
            aria-label={t("aiApprovalDialog.timeRemaining", { minutes, seconds })}
          >
            <Clock className="h-3 w-3" />
            <span>{countdown}</span>
          </div>
        )}
      </div>
      {isUrgent && (
        <span className="sr-only" role="alert">
          {t("aiApprovalDialog.urgentWarning")}
        </span>
      )}

      {/* Countdown progress bar */}
      {showCountdown && (
        <div
          className="mt-2 h-0.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800"
          role="progressbar"
          aria-valuenow={Math.round(progressPct)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t("aiApprovalDialog.progressLabel")}
        >
          <div
            className={cn(
              "h-full rounded-full bg-amber-500/60 transition-all duration-1000 ease-linear",
              widthPercentClass(progressPct),
            )}
          />
        </div>
      )}

      {standingInstructionConflict && (
        <div
          role="alert"
          data-testid="approval-standing-instruction-banner"
          className="mt-2 rounded-md border border-destructive/50 bg-destructive/10 px-2.5 py-1.5 text-xs font-medium text-destructive"
        >
          {t("wisp.instruction.conflictBanner", { text: standingInstructionConflict.text })}
        </div>
      )}

      <p className="mt-2 text-sm text-gray-700 dark:text-gray-300">
        {description}
      </p>
      <ApprovalAskReason reason={askReason} testId={`${testIdPrefix}-ask-reason`} />

      {intentBacked && !canSelfDecide && !resolution && (
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          {t("aiApprovalDialog.pendingApproverDescription")}
        </p>
      )}

      {/* #9431: the wait ended — decided here or anywhere else, expired
          (#12079), or settled. Said in words; the buttons below are disabled
          or hidden. Only "approved" gets the check: any other value, including
          one this build does not know, reads as not approved. */}
      {resolution && (
        <p
          role="status"
          data-testid={`${testIdPrefix}-resolved`}
          className="mt-2 flex items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-gray-200"
        >
          {resolution === "approved" ? (
            <Check className="h-3.5 w-3.5 text-green-500" />
          ) : (
            <X className="h-3.5 w-3.5 text-gray-500" />
          )}
          {resolution === "approved"
            ? t("aiApprovalDialog.resolvedApproved")
            : resolution === "not_approved"
              ? t("aiApprovalDialog.resolvedNotApproved")
              : resolution === "expired"
                ? t("aiApprovalDialog.expired")
                : t("aiApprovalDialog.resolvedEnded")}
        </p>
      )}

      {policyRefusal && !resolution && (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-policy-refused`}
          className="mt-2 rounded-md border border-amber-500/50 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
        >
          <p>{t("aiApprovalDialog.policyRefused")}</p>
          <a
            href={approvalsPageHref(policyRefusal.approvalRequestId)}
            onClick={(event) => claimSamePageHashClick(event)}
            data-testid={`${testIdPrefix}-open-approvals`}
            className="mt-1 inline-block font-medium underline underline-offset-2 hover:no-underline"
          >
            {t("aiApprovalDialog.openInApprovals")}
          </a>
        </div>
      )}

      {scriptRunContext && <RunContextRow ctx={scriptRunContext} />}

      {deviceContext && <DeviceBadge ctx={deviceContext} />}

      {/* #11674: what is being approved — a ticket reply's text and recipient,
          or the memory Wisp will store — always visible, never only in the
          collapsed parameters below. */}
      <ApprovalContentPreview toolName={toolName} input={input} ticketContext={ticketContext} />

      {deviceList && (
        <ApprovalDeviceList list={deviceList} testId={`${testIdPrefix}-device-list`} className="mt-2 text-xs" />
      )}

      {proposalId ? (
        <ScriptProposalApprovalCard
          proposalId={proposalId}
          readOnly={proposalReadOnly}
          onApprove={(acknowledgedPatterns) =>
            intentBacked
              ? void handleIntentDecision("approve", { acknowledgedPatterns })
              : onApprove()
          }
          onReject={() => (intentBacked ? void handleIntentDecision("deny") : onReject())}
          onChanged={onIntentDecided}
        />
      ) : (
        <ApprovalParameters input={input} className="mt-2" />
      )}

      {/* Legacy (non-intent) Tier-2 path — unchanged, but suppressed for a
          proposal-backed run: the card above already owns Approve/Reject via
          its own onApprove/onReject callbacks. */}
      {!intentBacked && !proposalId && (
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={onApprove}
            disabled={Boolean(resolution)}
            className="flex items-center gap-1.5 rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
            {t("aiApprovalDialog.approve")}
          </button>
          <button
            type="button"
            onClick={onReject}
            disabled={Boolean(resolution)}
            className="flex items-center gap-1.5 rounded-md bg-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-300 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
          >
            <X className="h-3.5 w-3.5" />
            {t("aiApprovalDialog.reject")}
          </button>
        </div>
      )}

      {/* Sole-operator inline self-approve: the server fanned the approval
          row out to the requester, so deciding it here is legitimate — the
          approve path attaches a WebAuthn L3 proof (Touch ID / Windows
          Hello), which is exactly what the decide handler's self-approve
          gate requires. Multi-approver intents never get these buttons
          (selfApprovalRequestId is undefined — four-eyes preserved).

          Hidden once the row is settled (`decided`) or terminally unusable
          (`unavailable` — a 409/410 from the server), so a doomed retry is
          never offered.

          Gated on "not yet decided" rather than on idle|deciding: in the
          `needs_device` state only APPROVE is impossible (no registered
          authenticator ⇒ no L3 proof). Deny needs no proof at all, so it must
          survive — otherwise the user's only exits from `needs_device` are
          registering an authenticator or waiting out the 5-minute expiry.

          Suppressed for a proposal-backed run: the card's own Approve/Deny
          buttons call handleIntentDecision directly (see onApprove/onReject
          above), so this row would otherwise duplicate them. */}
      {/* #13279: the critical re-auth, once the server has asked for it. Shown
          for a proposal-backed run too: its card's Approve sends it. */}
      {canSelfDecide &&
        selfApprovalRequestId &&
        reauth.required(selfApprovalRequestId) &&
        !resolution &&
        (intentDecideState === "idle" || intentDecideState === "deciding") && (
        // Without a way to confirm this is the one sentence that the press brings, so it is read out.
        <div role={canConfirm ? undefined : "alert"}>
          <ApprovalReauthEntry
            {...reauth.entryProps(selfApprovalRequestId, intentDecideState === "deciding", () => setIntentError(null))}
          />
        </div>
      )}

      {canSelfDecide &&
        !proposalId &&
        !resolution &&
        intentDecideState !== "decided" &&
        intentDecideState !== "unavailable" && (
        <div className="mt-3 flex gap-2">
          {intentDecideState !== "needs_device" && (
            <button
              type="button"
              data-testid={`${testIdPrefix}-approve`}
              disabled={
                intentDecideState === "deciding" ||
                (selfApprovalRequestId !== undefined && !reauth.ready(selfApprovalRequestId))
              }
              onClick={() => handleIntentDecision("approve")}
              className="flex items-center gap-1.5 rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-500 disabled:opacity-50"
            >
              {verifiesOnApprove ? (
                <Fingerprint className="h-3.5 w-3.5" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {intentDecideState === "deciding"
                ? verifiesOnApprove
                  ? t("aiApprovalDialog.verifying")
                  : t("aiApprovalDialog.approving")
                : verifiesOnApprove
                  ? t("aiApprovalDialog.approveVerify")
                  : t("aiApprovalDialog.approve")}
            </button>
          )}
          <button
            type="button"
            data-testid={`${testIdPrefix}-deny`}
            disabled={intentDecideState === "deciding"}
            onClick={() => handleIntentDecision("deny")}
            className="flex items-center gap-1.5 rounded-md bg-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-300 disabled:opacity-50 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
          >
            <X className="h-3.5 w-3.5" />
            {t("aiApprovalDialog.deny")}
          </button>
        </div>
      )}

      {/* Terminal confirmation — the parent normally unmounts the card here,
          but if that clear lags the user sees a settled result rather than a
          permanently disabled "Waiting for verification…" button. */}
      {canSelfDecide && intentDecideState === "decided" && (
        <p
          role="status"
          className="mt-3 flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300"
        >
          {decidedAs === "deny" ? (
            <X className="h-3.5 w-3.5 text-gray-500" />
          ) : (
            <Check className="h-3.5 w-3.5 text-green-500" />
          )}
          {decidedAs === "deny"
            ? t("aiApprovalDialog.deniedToast")
            : t("aiApprovalDialog.approvedToast")}
        </p>
      )}

      {canSelfDecide && intentError && (canConfirm || intentError !== reauth.message("reauthRequired")) && (
        <p role="alert" data-testid={`${testIdPrefix}-error`} className="mt-2 text-xs text-red-500">
          {intentError}
        </p>
      )}

      {canSelfDecide && intentDecideState === "needs_device" && (
        <div className="mt-3 rounded-md bg-gray-100/60 px-3 py-2 text-xs text-gray-600 dark:bg-gray-800/60 dark:text-gray-300">
          {t("aiApprovalDialog.noApproverDevice")}{" "}
          <button
            type="button"
            onClick={() => navigateTo("/settings/profile")}
            className="font-medium text-blue-500 underline hover:text-blue-400"
          >
            {t("aiApprovalDialog.registerDevice")}
          </button>
        </div>
      )}
    </div>
  );
}
