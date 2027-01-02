import { forwardRef } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { History } from "lucide-react";
import { formatDateTime } from "@/lib/dateTimeFormat";

export type FeedbackOutcome = "true_positive" | "false_positive";
export const OUTCOMES = ["true_positive", "false_positive"] as const;
/** What the last person who looked at a score said about it. */
export type Judgement = {
  outcome: FeedbackOutcome;
  /** Null when it was given without one. */
  score: number | null;
  judgedAt: string;
  /** Null when the reader may not see that account. */
  judgedBy: string | null;
  /** The score has another level now than the one it was given for. */
  outdated: boolean;
};
export const outcomeLabel = (outcome: FeedbackOutcome, t: TFunction<"security">): string =>
  outcome === "true_positive" ? t("securityUserRiskPage.truePositive") : t("securityUserRiskPage.falsePositive");

/** The outcomes a person can still give: one that holds can only be changed. */
export const outcomesToOffer = (judgement: Judgement | null | undefined): readonly FeedbackOutcome[] =>
  !judgement || judgement.outdated || judgement.score === null
    ? OUTCOMES
    : OUTCOMES.filter((outcome) => outcome !== judgement.outcome);

/** What, for which score, by whom and when, in one line that wraps. */
const judgementText = (judgement: Judgement, t: TFunction<"security">): string =>
  [
    outcomeLabel(judgement.outcome, t),
    judgement.score === null
      ? t("securityUserRiskPage.judgement.noScore")
      : t("securityUserRiskPage.judgement.forScore", { score: judgement.score }),
    judgement.judgedBy
      ? t("securityUserRiskPage.judgement.by", { name: judgement.judgedBy })
      : t("securityUserRiskPage.judgement.byUnknown"),
    formatDateTime(judgement.judgedAt, { dateStyle: "medium", timeStyle: "short" }),
  ].join(" · ");

const titleOf = (judgement: Judgement, t: TFunction<"security">): string =>
  judgement.outdated ? t("securityUserRiskPage.judgement.older") : t("securityUserRiskPage.judgement.last");

/** The judgement in the row of a person. */
export function JudgementLine({ judgement, testId }: { judgement: Judgement; testId: string }) {
  const { t } = useTranslation("security");
  return (
    <div className="mt-2 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-testid={testId}>
      <span className="font-medium">{titleOf(judgement, t)}:</span> {judgementText(judgement, t)}
    </div>
  );
}

/** The judgement in the record of a person. `canJudge`: the reader can give another one. */
export const JudgementNote = forwardRef<HTMLDivElement, { judgement: Judgement; canJudge: boolean }>(
  function JudgementNote({ judgement, canJudge }, ref) {
    const { t } = useTranslation("security");
    return (
      <div
        ref={ref}
        tabIndex={-1}
        className="flex items-start gap-2 rounded-md border bg-muted/30 p-3 text-sm"
        data-testid="user-risk-judgement"
      >
        <History className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <p className="font-medium">{titleOf(judgement, t)}</p>
          <p className="text-muted-foreground">{judgementText(judgement, t)}</p>
          {judgement.outdated && canJudge && <p className="mt-1">{t("securityUserRiskPage.judgement.judgeAgain")}</p>}
        </div>
      </div>
    );
  },
);
