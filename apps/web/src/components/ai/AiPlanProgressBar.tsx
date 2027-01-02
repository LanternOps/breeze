import { Square, CheckCircle2, XCircle, Loader2 } from "lucide-react";
import type { ActionPlanStep } from "@breeze/shared";
import { cn, formatToolName, widthPercentClass } from "@/lib/utils";
import { useTranslation } from "react-i18next";

interface AiPlanProgressBarProps {
  steps: ActionPlanStep[];
  currentStepIndex: number;
  status: "executing" | "completed" | "aborted";
  onAbort?: () => void;
}

export default function AiPlanProgressBar({
  steps,
  currentStepIndex,
  status,
  onAbort,
}: AiPlanProgressBarProps) {
  const { t } = useTranslation("ai");
  const completedCount = steps.filter((s) => s.status === "completed").length;
  const progressPct =
    steps.length > 0 ? (completedCount / steps.length) * 100 : 0;
  const currentStep = steps[currentStepIndex];
  const isFinished = status === "completed" || status === "aborted";

  return (
    <div className="my-2 rounded-lg border border-primary/40 bg-primary/10 p-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          {status === "executing" && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary-ink" />
          )}
          {status === "completed" && (
            <CheckCircle2 className="h-3.5 w-3.5 text-success-ink" />
          )}
          {status === "aborted" && (
            <XCircle className="h-3.5 w-3.5 text-destructive-ink" />
          )}
          <span className="text-xs font-medium text-foreground">
            {isFinished
              ? status === "completed"
                ? t("aiPlanProgressBar.completed", {
                    completed: completedCount,
                    total: steps.length,
                  })
                : t("aiPlanProgressBar.aborted", { step: currentStepIndex + 1 })
              : t("aiPlanProgressBar.executing", {
                  step: currentStepIndex + 1,
                  total: steps.length,
                })}
          </span>
        </div>
        {!isFinished && onAbort && (
          <button
            onClick={onAbort}
            className="flex items-center gap-1 rounded bg-destructive px-2 py-1 text-xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/90"
          >
            <Square className="h-3 w-3" />
            {t("aiPlanProgressBar.stop")}
          </button>
        )}
      </div>

      {/* Progress bar */}
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            "h-full rounded-full transition-all duration-500",
            status === "aborted"
              ? "bg-destructive/60"
              : status === "completed"
                ? "bg-success/60"
                : "bg-primary/60",
            widthPercentClass(progressPct),
          )}
        />
      </div>

      {/* Current step name */}
      {!isFinished && currentStep && (
        <p className="mt-1.5 text-xs text-foreground/70 dark:text-muted-foreground truncate">
          {formatToolName(currentStep.toolName)}
          {currentStep.reasoning && (
            <span className="text-foreground/70 dark:text-muted-foreground">
              {" "}
              — {currentStep.reasoning}
            </span>
          )}
        </p>
      )}

      {/* Step indicators */}
      <div className="mt-2 flex gap-1">
        {steps.map((step, i) => (
          <div
            key={i}
            className={`h-1 flex-1 rounded-full ${
              step.status === "completed"
                ? "bg-success"
                : step.status === "failed"
                  ? "bg-destructive"
                  : step.status === "executing"
                    ? "bg-primary animate-pulse"
                    : step.status === "skipped"
                      ? "bg-muted-foreground/70"
                      : "bg-muted-foreground/30"
            }`}
            title={t("aiPlanProgressBar.stepTitle", {
              step: i + 1,
              name: formatToolName(step.toolName),
            })}
          />
        ))}
      </div>
    </div>
  );
}
