/**
 * Antivirus condition handler (#5291 W04).
 *
 * `securityStatus.realTimeProtection` and `.definitionsDate` are nullable —
 * the agent may simply never have reported a security posture for a device.
 * A `null` here is "no data", NOT "protection is off" / "definitions are
 * stale". Treating a nullable boolean/timestamp with a loose falsy check
 * (`!realTimeProtection`, `!definitionsDate`) conflates "unknown" with "bad"
 * and fires false alerts on devices we've simply never heard from. Every
 * check below evaluates the three states explicitly: known-bad (breach),
 * known-good (no breach), and unknown (no breach, with a "no data"
 * description so the caller can tell the two false cases apart).
 */
import { eq } from 'drizzle-orm';
import { db } from '../../../db';
import { securityStatus } from '../../../db/schema';
import type { ConditionHandler } from '../registry';
import type { ConditionResult } from '../types';

export interface AntivirusCondition {
  type: 'antivirus';
  check: 'not_protected' | 'definitions_stale' | 'realtime_disabled' | 'threats_present';
  staleAfterDays?: number;
  minThreatCount?: number;
  /** For `not_protected` and `realtime_disabled`: how long every report must have said "off". */
  durationMinutes?: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;

/**
 * Whether the reports said "off" for `minutes` (#14505): from the first one to
 * the last one, not to now. After a single wrong reading a device that goes
 * offline would otherwise look unprotected for longer and longer.
 */
function offLongEnough(status: { offSince: Date | null; updatedAt: Date }, minutes: number | undefined): boolean {
  if (!minutes) return true;
  return status.offSince !== null && status.updatedAt.getTime() - status.offSince.getTime() >= minutes * MS_PER_MINUTE;
}

export const antivirusHandler: ConditionHandler = {
  type: 'antivirus',

  async evaluate(condition: unknown, deviceId: string): Promise<ConditionResult> {
    const cond = condition as AntivirusCondition;

    const [status] = await db
      .select({
        realTimeProtection: securityStatus.realTimeProtection,
        definitionsDate: securityStatus.definitionsDate,
        threatCount: securityStatus.threatCount,
        offSince: securityStatus.realTimeProtectionOffSince,
        updatedAt: securityStatus.updatedAt,
      })
      .from(securityStatus)
      .where(eq(securityStatus.deviceId, deviceId))
      .limit(1);

    if (!status) {
      return { passed: false, description: 'No antivirus status reported' };
    }

    switch (cond.check) {
      case 'realtime_disabled': {
        if (status.realTimeProtection === null) {
          return { passed: false, description: 'Real-time protection status unknown (no data reported)' };
        }
        const off = status.realTimeProtection === false;
        const passed = off && offLongEnough(status, cond.durationMinutes);
        if (off && !passed) {
          return { passed, description: `Real-time protection is disabled, not yet for ${cond.durationMinutes}min` };
        }
        if (passed && cond.durationMinutes) {
          return { passed, description: `Real-time protection is disabled for ${cond.durationMinutes}min` };
        }
        return {
          passed,
          description: passed ? 'Real-time protection is disabled' : 'Real-time protection is enabled',
        };
      }

      case 'not_protected': {
        if (status.realTimeProtection === null) {
          return { passed: false, description: 'Protection status unknown (no data reported)' };
        }
        const off = status.realTimeProtection === false;
        const passed = off && offLongEnough(status, cond.durationMinutes);
        if (off && !passed) {
          return { passed, description: `Device is not protected, not yet for ${cond.durationMinutes}min` };
        }
        if (passed && cond.durationMinutes) {
          return { passed, description: `Device is not protected for ${cond.durationMinutes}min` };
        }
        return {
          passed,
          description: passed ? 'Device is not protected' : 'Device is protected',
        };
      }

      case 'definitions_stale': {
        const staleAfterDays = cond.staleAfterDays ?? 1;
        if (!status.definitionsDate) {
          return { passed: false, description: 'Definitions date unknown (no data reported)' };
        }
        const ageDays = Math.floor((Date.now() - status.definitionsDate.getTime()) / MS_PER_DAY);
        const passed = ageDays > staleAfterDays;
        return {
          passed,
          description: passed
            ? `Antivirus definitions are ${ageDays} days old (stale after ${staleAfterDays})`
            : `Antivirus definitions are ${ageDays} days old`,
          actualValue: ageDays,
        };
      }

      case 'threats_present': {
        const minThreatCount = cond.minThreatCount ?? 1;
        const threatCount = status.threatCount;
        const passed = threatCount >= minThreatCount;
        return {
          passed,
          description: passed
            ? `${threatCount} threat(s) detected (threshold: ${minThreatCount})`
            : `${threatCount} threat(s) detected`,
          actualValue: threatCount,
        };
      }

      default:
        return { passed: false, description: `Unknown antivirus check: ${String((cond as { check?: unknown }).check)}` };
    }
  },

  validate(condition: unknown, path: string): string[] {
    const errors: string[] = [];
    const c = condition as Record<string, unknown>;

    if (!['not_protected', 'definitions_stale', 'realtime_disabled', 'threats_present'].includes(c.check as string)) {
      errors.push(`${path}.check: Invalid check`);
    }
    if (c.check === 'definitions_stale' && (typeof c.staleAfterDays !== 'number' || c.staleAfterDays <= 0)) {
      errors.push(`${path}.staleAfterDays: Must be a positive number`);
    }
    if (c.durationMinutes !== undefined && typeof c.durationMinutes !== 'number') {
      errors.push(`${path}.durationMinutes: Must be a number`);
    }

    return errors;
  }
};
