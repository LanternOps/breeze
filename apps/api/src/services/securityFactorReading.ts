/**
 * Whether a posture factor's score came from a reading. `securityPosture.ts`
 * scores a value the agent did not send with a stand-in; a stand-in is neither
 * a problem nor a good result, so a reader that counts devices must leave it
 * out. The score and its weights are not touched here.
 */
import type { SecurityPostureItem } from './securityPosture';

type SecurityFactorKey = keyof SecurityPostureItem['factors'];
type FactorLike = Pick<SecurityPostureItem['factors'][SecurityFactorKey], 'score' | 'dataGap' | 'evidence'>;

/** `below` the limit on a measured value, `ok`, or `no_data` when what was read does not decide it. */
export type FactorReading = 'below' | 'ok' | 'no_data';

/** The antivirus score's start by real-time protection reading; `unread` is the stand-in. */
export const AV_START_SCORE = { on: 85, off: 20, unread: 50 } as const;
/** What a missing definitions date takes off the antivirus score. */
export const AV_UNDATED_PENALTY = 10;
/** The settings `scorePasswordPolicy` checks. */
export const PASSWORD_CHECKS = 4;

export function factorReading(key: SecurityFactorKey, factor: FactorLike, limit: number): FactorReading {
  const evidence = factor.evidence ?? {};

  if (key === 'av_health') {
    // An open threat is a measured problem, whatever its weight in the score.
    if (Number(evidence.activeThreats) > 0 || Number(evidence.threatCount) > 0) return 'below';
    // Partial readings: judge the score as if what was not read were good. Still
    // below, a measured part (off, old definitions) is the problem.
    const protectionUnread = evidence.realTimeProtection === null;
    const definitionsUnread = evidence.definitionsAgeHours === null;
    if (protectionUnread || definitionsUnread) {
      const best = factor.score
        + (protectionUnread ? AV_START_SCORE.on - AV_START_SCORE.unread : 0)
        + (definitionsUnread ? AV_UNDATED_PENALTY : 0);
      return best < limit ? 'below' : 'no_data';
    }
  }

  // A setting the agent left out because it is zero or false: failed, though not scored.
  if (key === 'password_policy' && Number(evidence.failingLeftOut) > 0) return 'below';

  // A state the scorer has no rule for (`unsupported`: no way to encrypt) was
  // still reported, and is not encrypted, as on the Encryption page.
  const encryptionReported = key === 'encryption' && typeof evidence.reportedStatus === 'string'
    && evidence.reportedStatus.toLowerCase() !== 'unknown';
  if (factor.dataGap && !encryptionReported) return 'no_data';

  // Every setting that was read passed, but not every setting was read.
  if (key === 'password_policy' && typeof evidence.checksEvaluated === 'number'
    && evidence.checksEvaluated < PASSWORD_CHECKS && factor.score >= 100) return 'no_data';

  // The scorer gives a version it does not recognize a low score, a blank one too.
  if (key === 'os_currency' && typeof evidence.osVersion === 'string'
    && ['', 'unknown'].includes(evidence.osVersion.trim().toLowerCase())) return 'no_data';

  return factor.score < limit ? 'below' : 'ok';
}

/**
 * Whether any factor of the device came from a reading. Every device gets a
 * posture snapshot, also one that sent nothing: its overall score is made of
 * stand-ins only. The OS version does not count, enrollment already sends it.
 */
export function hasSecurityReading({ factors }: Pick<SecurityPostureItem, 'factors'>): boolean {
  return (Object.keys(factors) as SecurityFactorKey[]).some((key) => key !== 'os_currency'
    && (!factors[key].dataGap || factorReading(key, factors[key], 0) !== 'no_data'));
}

/** What a set of devices says about one factor. */
export interface FactorSummary {
  /** The average over the devices that sent a reading, null when none did. */
  score: number | null;
  /** Devices with a measured value below the limit. */
  affected: number;
  /** Devices whose readings do not decide the factor. */
  noData: number;
}

/** One factor over many devices. A stand-in for a value nobody sent counts nowhere. */
export function summarizeFactor(
  posture: ReadonlyArray<Pick<SecurityPostureItem, 'factors'>>,
  key: SecurityFactorKey,
  limit: number,
): FactorSummary {
  let sum = 0;
  let measured = 0;
  let affected = 0;
  let noData = 0;
  for (const { factors } of posture) {
    const factor = factors[key];
    const reading = factorReading(key, factor, limit);
    if (reading === 'below') affected += 1;
    else if (reading === 'no_data') noData += 1;
    // A partial reading decides nothing about the device, but its score is a
    // reading. The score of an unknown OS version is a stand-in without a data gap.
    if (reading !== 'no_data' || (!factor.dataGap && key !== 'os_currency')) {
      sum += factor.score;
      measured += 1;
    }
  }
  return { score: measured > 0 ? Math.round(sum / measured) : null, affected, noData };
}
