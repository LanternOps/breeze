// #12956 W03b (plan D11): the web reader of a policy-decided attempt
// (`ConcernProposal.attempt`, and the same shape on an approvals row) and the
// words for why one was withdrawn. The wire carries machine reasons
// (`kill:engaged`); a person never sees one, so each reason is mapped to a
// category with a sentence in every locale.
import {
  WISP_ATTEMPT_PHASES,
  WISP_WITHDRAWAL_REASONS,
  type WispAttemptPhase,
  type WispConcernAttempt,
  type WispWithdrawalReason,
} from '@breeze/shared';

const PHASES: ReadonlySet<unknown> = new Set(WISP_ATTEMPT_PHASES);
const REASONS: ReadonlySet<unknown> = new Set(WISP_WITHDRAWAL_REASONS);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * `attempt` off the wire. An absent attempt (an older API), a phase this build
 * does not know, or a malformed value reads as none, so the card falls back to
 * what its state says. A withdrawn attempt's reason this build does not know
 * is `other`; any other phase carries no reason.
 */
export function parseWispAttempt(raw: unknown): WispConcernAttempt | null {
  if (!isRecord(raw) || !PHASES.has(raw.phase)) return null;
  const phase = raw.phase as WispAttemptPhase;
  if (phase !== 'withdrawn') return { phase, reason: null };
  return { phase, reason: REASONS.has(raw.reason) ? (raw.reason as WispWithdrawalReason) : 'other' };
}

/** One sentence each in the `wispConcerns.proposal.attempt.why` locale group. */
export const WITHDRAWAL_CATEGORIES = [
  'switchedOff',
  'shape',
  'policy',
  'runStopped',
  'runSlotUsed',
  'kill',
  'wispOff',
  'agent',
  'grant',
  'standing',
  'promotion',
  'pausedHere',
  'history',
  'repeat',
  'cap',
  'deviceUnreachable',
  'observation',
  'level',
  'finalCheck',
  'expired',
  'other',
] as const;
export type WithdrawalCategory = (typeof WITHDRAWAL_CATEGORIES)[number];

/** Which sentence says why an attempt was withdrawn; unknown or null is `other`. */
export function withdrawalCategory(reason: WispWithdrawalReason | null): WithdrawalCategory {
  if (!reason) return 'other';
  if (reason === 'lease_expired') return 'expired';
  if (reason === 'blocked') return 'pausedHere';
  if (reason === 'run:stopped') return 'runStopped';
  if (reason === 'run:slot_used') return 'runSlotUsed';
  if (reason === 'partner:wisp_off') return 'wispOff';
  if (reason === 'device:repeat_24h') return 'repeat';
  if (reason === 'device:gone' || reason === 'device:offline') return 'deviceUnreachable';
  if (reason === 'level:recorded') return 'level';
  if (reason === 'other') return 'other';
  const prefix = reason.includes(':') ? reason.slice(0, reason.indexOf(':')) : reason;
  switch (prefix) {
    case 'availability': return 'switchedOff';
    case 'shape': case 'run': return 'shape';
    case 'policy': return 'policy';
    case 'kill': return 'kill';
    case 'agent': return 'agent';
    case 'grant': return 'grant';
    case 'standing': return 'standing';
    case 'promotion': return 'promotion';
    case 'history': return 'history';
    case 'cap': return 'cap';
    case 'observation': return 'observation';
    case 'claim': case 'release': return 'finalCheck';
    default: return 'other';
  }
}
