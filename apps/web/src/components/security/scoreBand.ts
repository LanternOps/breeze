/**
 * How good a security score is: one scale for the overall score and for its
 * parts, on the dashboard, the security overview and the score page. The word,
 * the colours and the letter's tone all follow from it. The server judges the
 * parts at the same limits (`SCORE_LIMITS` in `api/src/routes/security/scoreAnswers.ts`).
 */
import { scoreStatusLabel } from './securityLabels';

/** From which score on a score is good or needs work; below both it is at risk. */
export const SCORE_LIMITS = { good: 80, warning: 60 } as const;

export type ScoreStatus = 'good' | 'warning' | 'critical';

export interface ScoreBand {
  status: ScoreStatus;
  /** Classes of the number, a chip and the bar; `mark` is also that of a dot. */
  text: string;
  chip: string;
  mark: string;
  /** The colour of a chart line. */
  line: string;
  /** The tone of a `SecurityStatCard`. */
  variant: 'success' | 'warning' | 'danger';
}

const BANDS: Record<ScoreStatus, ScoreBand> = {
  good: {
    status: 'good',
    text: 'text-success-ink',
    chip: 'bg-success/15 text-success-ink border-success/30',
    mark: 'bg-success',
    line: 'hsl(var(--success))',
    variant: 'success',
  },
  warning: {
    status: 'warning',
    text: 'text-warning-ink',
    chip: 'bg-warning/15 text-warning-ink border-warning/30',
    mark: 'bg-warning-strong',
    line: 'hsl(var(--warning-strong))',
    variant: 'warning',
  },
  critical: {
    status: 'critical',
    text: 'text-destructive-ink',
    chip: 'bg-destructive/15 text-destructive-ink border-destructive/30',
    mark: 'bg-destructive',
    line: 'hsl(var(--destructive))',
    variant: 'danger',
  },
};

/** The band of a score as it is shown: rounded. */
export function scoreBand(score: number): ScoreBand {
  const shown = Math.round(score);
  if (shown >= SCORE_LIMITS.good) return BANDS.good;
  return shown >= SCORE_LIMITS.warning ? BANDS.warning : BANDS.critical;
}

/** "Good", "Needs work" or "At risk". `t` is that of the `security` namespace. */
export const scoreWord = (score: number, t: (key: string) => string): string => scoreStatusLabel(scoreBand(score).status, t);
