import { useState, useEffect } from "react";
import {
  ListChecks,
  Check,
  X,
  Clock,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import type { ActionPlanStep } from "@breeze/shared";
import { cn, formatToolName, widthPercentClass } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import { approvalsPageHref, type ChatApprovalPolicyRefusal } from "@/lib/chatToolApproval";
import { claimSamePageHashClick } from "@/lib/samePageHashClick";

const AUTO_REJECT_MS = 10 * 60 * 1000; // 10 minutes

/** Keys that are internal identifiers */
const HIDDEN_INPUT_KEYS = new Set(["deviceId", "orgId", "siteId", "sessionId"]);

function filterInput(input: Record<string, unknown>): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!HIDDEN_INPUT_KEYS.has(k)) filtered[k] = v;
  }
  return filtered;
}

interface AiPlanReviewCardProps {
  steps: ActionPlanStep[];
  onApprove: () => void;
  onReject: () => void;
  /** The organization's approval policy refused the approve; finish it on the Approvals page. */
  policyRefusal?: ChatApprovalPolicyRefusal;
}

export default function AiPlanReviewCard({
  steps,
  onApprove,
  onReject,
  policyRefusal,
}: AiPlanReviewCardProps) {
  const { t } = useTranslation("ai");
  const [remainingMs, setRemainingMs] = useState(AUTO_REJECT_MS);
  const [expandedStep, setExpandedStep] = useState<number | null>(null);

  useEffect(() => {
    const start = Date.now();
    const interval = setInterval(() => {
      const remaining = AUTO_REJECT_MS - (Date.now() - start);
      if (remaining <= 0) {
        clearInterval(interval);
        onReject();
      } else {
        setRemainingMs(remaining);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [onReject]);

  const minutes = Math.floor(remainingMs / 60000);
  const seconds = Math.floor((remainingMs % 60000) / 1000);
  const countdown = `${minutes}:${seconds.toString().padStart(2, "0")}`;
  const progressPct = (remainingMs / AUTO_REJECT_MS) * 100;

  return (
    <div className="my-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ListChecks className="h-4 w-4 text-primary" />
          <span className="text-sm font-medium text-primary">
            {t("aiPlanReviewCard.title")}
          </span>
          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
            {t("aiPlanReviewCard.stepCount", { count: steps.length })}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock className="h-3 w-3" />
          <span>{countdown}</span>
        </div>
      </div>

      {/* Countdown progress bar */}
      <div className="mt-2 h-0.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            "h-full rounded-full bg-primary/60 transition-all duration-1000 ease-linear",
            widthPercentClass(progressPct),
          )}
        />
      </div>

      {/* Steps list */}
      <div className="mt-3 space-y-1">
        {steps.map((step, stepIdx) => {
          const isExpanded = expandedStep === stepIdx;
          const visibleInput = filterInput(step.input);
          const hasVisibleInput = Object.keys(visibleInput).length > 0;

          return (
            <div
              key={stepIdx}
              className="rounded-md bg-gray-100/40 px-2.5 py-2 dark:bg-gray-800/40"
            >
              <button
                onClick={() => setExpandedStep(isExpanded ? null : stepIdx)}
                className="flex w-full items-center gap-2 text-left"
              >
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-gray-200 text-xs text-gray-700 dark:bg-gray-700 dark:text-gray-300">
                  {stepIdx + 1}
                </span>
                {isExpanded ? (
                  <ChevronDown className="h-3 w-3 shrink-0 text-gray-500" />
                ) : (
                  <ChevronRight className="h-3 w-3 shrink-0 text-gray-500" />
                )}
                <span className="text-xs font-medium text-gray-900 truncate dark:text-gray-200">
                  {formatToolName(step.toolName)}
                </span>
              </button>
              {isExpanded && (
                <div className="mt-1.5 pl-10 space-y-1">
                  <p className="text-xs text-gray-400">{step.reasoning}</p>
                  {hasVisibleInput && (
                    <pre className="max-h-20 overflow-auto rounded bg-gray-100 px-2 py-1 text-xs text-gray-500 dark:bg-gray-900">
                      {JSON.stringify(visibleInput, null, 2)}
                    </pre>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {policyRefusal && (
        <div
          role="alert"
          data-testid="ai-plan-policy-refused"
          className="mt-3 rounded-md border border-amber-500/50 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
        >
          <p>{t("aiPlanReviewCard.policyRefused")}</p>
          <a
            href={approvalsPageHref(policyRefusal.approvalRequestId)}
            onClick={(event) => claimSamePageHashClick(event)}
            data-testid="ai-plan-open-approvals"
            className="mt-1 inline-block font-medium underline underline-offset-2 hover:no-underline"
          >
            {t("aiApprovalDialog.openInApprovals")}
          </a>
        </div>
      )}

      {/* Actions */}
      <div className="mt-3 flex gap-2">
        <button
          onClick={onApprove}
          className="flex items-center gap-1.5 rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-500"
        >
          <Check className="h-3.5 w-3.5" />
          {t("aiPlanReviewCard.approveAll")}
        </button>
        <button
          onClick={onReject}
          className="flex items-center gap-1.5 rounded-md bg-gray-200 px-3 py-1.5 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
        >
          <X className="h-3.5 w-3.5" />
          {t("aiPlanReviewCard.reject")}
        </button>
      </div>
    </div>
  );
}
