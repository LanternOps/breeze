import type { AuthContext } from '../../middleware/auth';
import { hasSecurityReading, summarizeFactor } from '../../services/securityFactorReading';
import type { SecurityPostureItem } from '../../services/securityPosture';
import {
  buildBe9Recommendations,
  computeSecurityScore,
  getRecommendationStatusMap,
  resolveRecommendationStatus,
  type toStatusResponse,
} from './helpers';
import { postureComponentModel } from './schemas';

// The score answers of the security overview and the score page. The AI tool
// `get_security_compliance` answers from the same functions.

/**
 * From which score on a score is good or needs work; below both it is at risk.
 * The same for the overall score and for its parts. The web console has them in
 * `components/security/scoreBand.ts`; `scoreAnswers.test.ts` compares the two.
 */
const SCORE_LIMITS = { good: 80, warning: 60 } as const;

/** A factor score under this counts the device as affected. */
const AFFECTED_BELOW = SCORE_LIMITS.good;

type StatusResponse = ReturnType<typeof toStatusResponse>;

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function gradeOf(score: number | null): string | null {
  if (score === null) return null;
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  return score >= 60 ? 'D' : 'F';
}

function stateOf(score: number | null): 'good' | 'warning' | 'critical' | 'no_data' {
  if (score === null) return 'no_data';
  if (score >= SCORE_LIMITS.good) return 'good';
  return score >= SCORE_LIMITS.warning ? 'warning' : 'critical';
}

/** The average of the devices' overall scores; null when none of them sent a reading, only stand-ins. */
export function averagePostureScore(posture: SecurityPostureItem[]): number | null {
  return posture.some(hasSecurityReading) ? mean(posture.map((item) => item.overallScore)) : null;
}

/** The overall score, or null when no device was measured. */
export function overallSecurityScore(
  posture: SecurityPostureItem[],
  statuses: StatusResponse[],
  threats: Parameters<typeof computeSecurityScore>[1],
): number | null {
  const score = averagePostureScore(posture);
  if (score !== null) return score;
  const reported = statuses.filter((status) => status.reported);
  return reported.length > 0 ? computeSecurityScore(reported, threats) : null;
}

export function scoreBreakdown(posture: SecurityPostureItem[]) {
  const overallScore = averagePostureScore(posture);
  return {
    overallScore,
    grade: gradeOf(overallScore),
    devicesAudited: posture.length,
    components: postureComponentModel.map((component) => {
      const { score, affected, noData } = summarizeFactor(posture, component.category, AFFECTED_BELOW);
      return {
        category: component.category,
        label: component.label,
        score,
        weight: component.weight,
        status: stateOf(score),
        affectedDevices: affected,
        noDataDevices: noData,
        totalDevices: posture.length,
      };
    }),
  };
}

/** The recommendations nobody completed or dismissed, as the recommendations page judges it. */
export async function listOpenRecommendations(auth: AuthContext, orgId?: string) {
  const result = await buildBe9Recommendations(auth, orgId);
  if (result.error || result.recommendations.length === 0) return [];
  const statusMap = await getRecommendationStatusMap(auth, orgId);
  return result.recommendations.filter(
    (rec) => resolveRecommendationStatus(rec.id, result.affectedByOrg?.get(rec.id), statusMap) === 'open',
  );
}
