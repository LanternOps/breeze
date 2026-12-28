/**
 * When a device group's stored members were last brought in line with its
 * rule (#13184 contract C2), and Refresh (contract C4). Organization groups
 * read "Evaluated <time>"; partner groups keep their per-organization copy.
 *
 * `GroupEvaluationStatus` is presentational (contract C11: `evaluation`,
 * `ownerScope`, `onRefresh`, `refreshing`); `useGroupRefresh` is the Refresh
 * action: `POST /device-groups/:id/evaluate` through runAction, then a re-read
 * of the group every 5 seconds for at most 2 minutes until its evaluated time
 * moves. `watch` is those re-reads alone, after a save queued the evaluation.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { fetchWithAuth } from "@/stores/auth";
import { runAction, ActionError } from "@/lib/runAction";
import type { GroupOwnerScope } from "./partnerGroups";

/** Mirrors `GroupEvaluation` in apps/api/src/services/deviceGroupEvaluationState.ts. */
export interface GroupEvaluation {
  state: "pending" | "current" | "partial";
  evaluatedAt: string | null;
  failedOrgs: number;
  /**
   * When an evaluation of the group last failed, if none has succeeded since
   * (#13430). Optional: an API from before #13430 does not send it.
   */
  failedAt?: string | null;
}

export const GROUP_REFRESH_POLL_INTERVAL_MS = 5_000;
export const GROUP_REFRESH_POLL_TIMEOUT_MS = 120_000;
const MAX_REREADS = GROUP_REFRESH_POLL_TIMEOUT_MS / GROUP_REFRESH_POLL_INTERVAL_MS;
const RATE_LIMITED = "GROUP_REFRESH_RATE_LIMITED";

/**
 * How the last Refresh ended: the evaluated time moved, or the 2-minute wait
 * ran out with the evaluation still queued.
 */
export type GroupRefreshOutcome = "evaluated" | "timedOut";

/**
 * An organization group with no rule in effect (static, or dynamic with no
 * rule) has nothing to evaluate: the API answers `current` with no time.
 */
export function groupHasNothingToEvaluate(ownerScope: GroupOwnerScope, evaluation: GroupEvaluation): boolean {
  return ownerScope === "organization" && evaluation.state === "current" && evaluation.evaluatedAt === null;
}

export interface GroupEvaluationStatusProps {
  groupId: string;
  evaluation: GroupEvaluation;
  ownerScope: GroupOwnerScope;
  onRefresh?(): void;
  refreshing?: boolean;
  /** Seconds until Refresh is accepted again, after a rate-limited Refresh. */
  retryAfterSeconds?: number | null;
  /** How the last Refresh ended; announced in the live region. */
  refreshOutcome?: GroupRefreshOutcome;
}

export function GroupEvaluationStatus({
  groupId,
  evaluation,
  ownerScope,
  onRefresh,
  refreshing = false,
  retryAfterSeconds,
  refreshOutcome,
}: GroupEvaluationStatusProps) {
  const { t } = useTranslation("devices");
  if (groupHasNothingToEvaluate(ownerScope, evaluation)) return null;

  const time = evaluation.evaluatedAt ? formatDateTime(evaluation.evaluatedAt) : null;
  let text: string;
  if (refreshing) {
    text = t("groupEvaluation.evaluating");
  } else if (ownerScope === "partner") {
    text = evaluation.state === "pending"
      ? t("partnerGroups.pending")
      : evaluation.state === "partial"
        ? t("partnerGroups.partial", { count: evaluation.failedOrgs, time: time ?? t("partnerGroups.notEvaluated") })
        : time ? t("partnerGroups.current", { time }) : t("partnerGroups.notEvaluated");
  } else {
    text = !time
      ? t("groupEvaluation.pending")
      : evaluation.state === "pending"
        ? t("groupEvaluation.pendingSince", { time })
        : t("groupEvaluation.evaluated", { time });
  }

  return (
    <div
      data-testid={`group-evaluation-${groupId}`}
      className={evaluation.state === "partial" && !refreshing
        ? "mt-2 text-xs text-amber-700 dark:text-amber-400"
        : "mt-2 text-xs text-muted-foreground"}
    >
      <div className="flex flex-wrap items-center gap-2">
        <p>{text}</p>
        {onRefresh && (
          <button
            type="button"
            data-testid={`group-refresh-${groupId}`}
            onClick={onRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-primary transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
          >
            <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
            {t("groupEvaluation.refresh")}
          </button>
        )}
      </div>
      {ownerScope === "partner" && evaluation.state === "partial" && !refreshing && (
        <p className="mt-1">{t("partnerGroups.retryHint")}</p>
      )}
      {evaluation.failedAt && !refreshing && (
        <p data-testid={`group-evaluation-failed-${groupId}`} className="mt-1 text-amber-700 dark:text-amber-400">
          {t("groupEvaluation.failed", { time: formatDateTime(evaluation.failedAt) })}
        </p>
      )}
      {/* Always rendered so screen readers announce what appears in it. */}
      <div role="status" aria-live="polite">
        {refreshing && <span className="sr-only">{t("groupEvaluation.evaluating")}</span>}
        {!refreshing && refreshOutcome === "evaluated" && <span className="sr-only">{text}</span>}
        {!refreshing && refreshOutcome === "timedOut" && (
          <p data-testid={`group-refresh-timeout-${groupId}`} className="mt-1">
            {t("groupEvaluation.stillQueued")}
          </p>
        )}
        {retryAfterSeconds != null && retryAfterSeconds > 0 && (
          <p data-testid={`group-refresh-retry-${groupId}`} className="mt-1">
            {t("groupEvaluation.retryAfter", { count: retryAfterSeconds })}
          </p>
        )}
      </div>
    </div>
  );
}

type RefreshableGroup = { id: string; evaluation?: GroupEvaluation | null };

/**
 * Refresh for any number of groups. `onEvaluated(groupId)` runs when the
 * group's evaluated time moves, or when the re-reads give up after 2 minutes,
 * so the caller re-reads its list either way; `refreshOutcomes` says which.
 */
export function useGroupRefresh(onEvaluated: (groupId: string) => void) {
  const { t } = useTranslation("devices");
  const [refreshingIds, setRefreshingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<Readonly<Record<string, number>>>({});
  const [refreshOutcomes, setRefreshOutcomes] = useState<Readonly<Record<string, GroupRefreshOutcome>>>({});
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mounted = useRef(true);
  const onEvaluatedRef = useRef(onEvaluated);
  onEvaluatedRef.current = onEvaluated;

  useEffect(() => {
    mounted.current = true;
    const pending = timers.current;
    return () => {
      mounted.current = false;
      pending.forEach((timer) => clearTimeout(timer));
      pending.clear();
    };
  }, []);

  const setTimer = (key: string, run: () => void, ms: number) => {
    // An unmount while a request was in flight: start nothing new.
    if (!mounted.current) return;
    const existing = timers.current.get(key);
    if (existing) clearTimeout(existing);
    timers.current.set(key, setTimeout(() => {
      timers.current.delete(key);
      if (mounted.current) run();
    }, ms));
  };

  const clearTimer = (key: string) => {
    const existing = timers.current.get(key);
    if (existing) clearTimeout(existing);
    timers.current.delete(key);
  };

  const setRefreshing = (groupId: string, on: boolean) => setRefreshingIds((prev) => {
    if (prev.has(groupId) === on) return prev;
    const next = new Set(prev);
    if (on) next.add(groupId);
    else next.delete(groupId);
    return next;
  });

  const setRetry = (groupId: string, seconds: number | null) => setRetryAfterSeconds((prev) => {
    if (seconds === null) {
      if (!(groupId in prev)) return prev;
      const { [groupId]: _removed, ...rest } = prev;
      return rest;
    }
    return { ...prev, [groupId]: seconds };
  });

  const setOutcome = (groupId: string, outcome: GroupRefreshOutcome | null) => setRefreshOutcomes((prev) => {
    if (outcome === null) {
      if (!(groupId in prev)) return prev;
      const { [groupId]: _removed, ...rest } = prev;
      return rest;
    }
    return { ...prev, [groupId]: outcome };
  });

  const reread = (groupId: string, baseline: string | null, attempt: number) => {
    setTimer(`poll:${groupId}`, async () => {
      let evaluation: GroupEvaluation | null = null;
      try {
        const response = await fetchWithAuth(`/device-groups/${groupId}`);
        if (response.ok) {
          const body = (await response.json().catch(() => null)) as { data?: { evaluation?: GroupEvaluation | null } } | null;
          evaluation = body?.data?.evaluation ?? null;
        }
      } catch {
        // A failed re-read is retried on the next tick, within the 2 minutes.
      }
      if (!mounted.current) return;
      const evaluated = evaluation !== null && evaluation.state !== "pending" && evaluation.evaluatedAt !== baseline;
      if (evaluated || attempt >= MAX_REREADS) {
        setRefreshing(groupId, false);
        setOutcome(groupId, evaluated ? "evaluated" : "timedOut");
        onEvaluatedRef.current(groupId);
        return;
      }
      reread(groupId, baseline, attempt + 1);
    }, GROUP_REFRESH_POLL_INTERVAL_MS);
  };

  const refresh = useCallback(async (group: RefreshableGroup) => {
    const groupId = group.id;
    // A new Refresh ends any countdown from an earlier one.
    clearTimer(`retry:${groupId}`);
    setRetry(groupId, null);
    setOutcome(groupId, null);
    setRefreshing(groupId, true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/device-groups/${groupId}/evaluate`, { method: "POST" }),
        errorFallback: t("groupEvaluation.refreshFailed"),
        friendly: (code) =>
          code === "MFA_REQUIRED" ? t("devicesPage.toasts.mfaRequired") : undefined,
        // A rate-limited Refresh is answered beside the button with its retry time.
        suppressErrorToast: (status, code) => status === 429 && code === RATE_LIMITED,
      });
    } catch (err) {
      if (!mounted.current) return;
      setRefreshing(groupId, false);
      if (err instanceof ActionError && err.status === 429) {
        const body = err.body as { retryAfterSeconds?: unknown } | undefined;
        const seconds = typeof body?.retryAfterSeconds === "number" && body.retryAfterSeconds > 0
          ? Math.ceil(body.retryAfterSeconds)
          : 60;
        // Counts down once a second against a deadline, so a late tick does not
        // stretch it, and clears when it runs out.
        const deadline = Date.now() + seconds * 1000;
        const tick = () => {
          const left = Math.ceil((deadline - Date.now()) / 1000);
          if (left <= 0) {
            setRetry(groupId, null);
            return;
          }
          setRetry(groupId, left);
          setTimer(`retry:${groupId}`, tick, Math.min(1000, deadline - Date.now()));
        };
        tick();
      }
      // Every other failure was toasted by runAction (a 503 with the server's message).
      return;
    }
    if (!mounted.current) return;
    reread(groupId, group.evaluation?.evaluatedAt ?? null, 1);
    // The timers and setters are stable refs; `t` is the only input.
  }, [t]);

  /** The re-reads of Refresh without queuing an evaluation: for a save that already queued one. */
  const watch = useCallback((group: RefreshableGroup) => {
    setOutcome(group.id, null);
    setRefreshing(group.id, true);
    reread(group.id, group.evaluation?.evaluatedAt ?? null, 1);
  }, []);

  return { refresh, watch, refreshingIds, retryAfterSeconds, refreshOutcomes };
}
