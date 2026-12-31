import '@/lib/i18n';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { PATCH_SKIP_REASONS } from './patchSkipReasons';

/**
 * Every code the API writes as the reason of a skipped patch job result has a
 * sentence. The codes are read from the API source, so a new one fails here
 * instead of reading as "no text yet" in the job.
 */
const here = dirname(fileURLToPath(import.meta.url));
const read = (path: string): string => readFileSync(resolve(here, path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const executor = read('../../../../api/src/jobs/patchJobExecutor.ts');
const finalizer = read('../../../../api/src/services/patchJobFinalizer.ts');
const ringWork = read('../../../../api/src/services/updateRingQueuedWork.ts');
const leftOut = read('../../../../api/src/services/patchDecisionLeftOut.ts');
const revalidation = read('../../../../api/src/services/installPatchesRevalidation.ts');
const payload = read('../../../../api/src/services/patchOutcomes/installPayload.ts');
const cancelPropagation = read('../../../../api/src/services/commandCancelPropagation.ts');
const claim = read('../../../../api/src/services/commandClaimEligibility.ts');
const dispatch = read('../../../../api/src/services/dispatchDeviceCommand.ts');
const authorization = read('../../../../api/src/services/commandAuthorizationSubject.ts');
const parked = read('../../../../api/src/services/unassignedPool/deliveryEligibility.ts');
const incarnation = read('../../../../api/src/services/commandIncarnation.ts');
const deviceCommands = read('../../../../api/src/routes/devices/commands.ts');
const requesterCheck = read('../../../../api/src/services/scriptCommandRevalidation.ts');

const constants = new Map<string, string>();
for (const source of [executor, finalizer, ringWork, leftOut, revalidation, authorization, parked, incarnation]) {
  for (const [, name, value] of source.matchAll(/const ([A-Z][A-Z0-9_]+) = '([a-z][a-z0-9_]*)'/g)) constants.set(name!, value!);
}

/** The code a literal or a constant stands for; a name this test does not know stops it, so none is passed over. */
function codeOf(token: string): string {
  const literal = /^'([^']*)'$/.exec(token)?.[1];
  const code = literal ?? constants.get(token);
  if (code === undefined) throw new Error(`Unknown skip reason "${token}": teach patchSkipReasonCoverage.test.ts where it is defined.`);
  return code;
}

/** The literals and constants of a union type. */
function union(source: string, start: RegExp): string[] {
  const match = start.exec(source);
  if (!match) throw new Error(`Not found in the API source: ${start}`);
  const body = source.slice(match.index + match[0].length);
  return body.slice(0, body.indexOf(';')).split('|').map((part) => part.trim().replace(/^typeof /, '')).filter(Boolean);
}

/** The third argument of each call, up to the comma or bracket that ends it. */
function skipArguments(): string[] {
  const found: string[] = [];
  for (const match of executor.matchAll(/(function\s+)?\bmarkDeviceSkipped\(/g)) {
    if (match[1]) continue;
    const args: string[] = [''];
    let depth = 0;
    for (let i = match.index + match[0].length; i < executor.length; i += 1) {
      const char = executor[i]!;
      if (char === ')' && depth === 0) break;
      if (char === '(') depth += 1;
      if (char === ')') depth -= 1;
      if (char === ',' && depth === 0) args.push('');
      else args[args.length - 1] += char;
    }
    found.push(args[2]!.trim());
  }
  return found;
}

/** Codes of `dispatchDeviceCommand` that belong to other kinds of command. */
const OTHER_COMMANDS_DISPATCH = new Set([
  "'backup_helper_update_required'", "'bitlocker_suspend_not_allowed'", "'bitlocker_suspend_delay'", "'bitlocker_choice_not_applicable'",
  'REQUESTER_NO_SCRIPT_AUTHORITY_REASON',
]);
/** Reasons a queued command is cancelled for that belong to other kinds of command. */
const OTHER_COMMANDS_CLAIM = new Set([
  "'approver_not_authorized'", "'removal_no_longer_applies'", "'deployment_cancelled'", "'restart_suspend_not_allowed'", "'restart_suspend_agent_too_old'",
  'LOCK_NO_LONGER_SUPPORTED_CANCEL_REASON', 'THREAT_RESTORE_NOT_SUPPORTED_CANCEL_REASON', "'isolation_episode_mismatch'", "'network-isolation-version-floor'",
  'OsFloorHoldReason', "'caller_verification_ended'", 'REHEARSAL_NOT_SUPPORTED', 'DR_RUN_STOPPED', 'DR_COMMAND_TOO_LATE', "'expired'",
]);

function dispatchCodes(): string[] {
  return union(dispatch, /ok: false;\s*code:/).filter((token) => !OTHER_COMMANDS_DISPATCH.has(token)).map(codeOf);
}

/** What `markDeviceSkipped` is called with: a literal, a constant, a choice of these, or the refusal of the send. */
function executorCodes(): string[] {
  const codesOf = (expression: string): string[] => {
    // `a ? X : b ? Y : Z`: X is always one name, and the rest is an expression again.
    const choice = /^[^?]*\?\s*([\w'.]+)\s*:\s*([\s\S]+)$/.exec(expression);
    if (choice) return [...codesOf(choice[1]!), ...codesOf(choice[2]!)];
    return expression === 'res.code' ? dispatchCodes() : [codeOf(expression)];
  };
  return skipArguments().flatMap(codesOf);
}

function apiSkipCodes(): string[] {
  return [...new Set([
    ...executorCodes(),
    ...[...payload.matchAll(/export type InstallPayloadRefusal = \{[\s\S]*?reason: ([^;]+);/g)].flatMap((m) => m[1]!.split('|').map((part) => codeOf(part.trim()))),
    ...union(leftOut, /type PatchLeftOutReason =/).map(codeOf),
    ...union(ringWork, /type RingQueuedWorkCancelReason =/).map(codeOf),
    ...['RUN_NOT_STARTED_IN_TIME', 'RUN_STOPPED_BEFORE_DEVICE', 'SUPERSEDED_ERROR_MESSAGE', 'REQUESTED_PATCHES_NO_LONGER_ELIGIBLE', 'HELD_VERSIONS_CHANGED'].map(codeOf),
    ...[...cancelPropagation.matchAll(/patchCancelReason \?\? ('[^']+')/g)].map((m) => codeOf(m[1]!)),
    ...[...executor.matchAll(/patchCancelReason: ('[^']+')/g)].map((m) => codeOf(m[1]!)),
    // A person's own cancel, as the device's history has it.
    ...[...deviceCommands.matchAll(/status: 'cancelled', reason: ('[^']+')/g)].map((m) => codeOf(m[1]!)),
    ...union(claim, /export type ClaimCancelReason =/).filter((token) => !OTHER_COMMANDS_CLAIM.has(token)).map(codeOf),
    ...[...requesterCheck.matchAll(/return ('[a-z_]+');/g)].map((m) => codeOf(m[1]!)),
  ])].sort();
}

describe('patch skip reason coverage', () => {
  it('finds the codes the API writes (a moved source file must not make this empty)', () => {
    const codes = apiSkipCodes();
    expect(codes).toEqual(expect.arrayContaining([
      'no_approved_patches', 'device_offline', 'device_offline_deadline_stale', 'held_version', 'declined', 'ring_deleted',
      'cancelled', 'superseded_by_next_occurrence', 'scope_changed', 'all_patches_held', 'command_creation_failed', 'user_cancelled',
    ]));
    expect(codes.length).toBeGreaterThan(38);
    expect(skipArguments().length).toBeGreaterThan(20);
  });

  it('has a sentence for each of them', () => {
    const missing = apiSkipCodes().filter((code) => !PATCH_SKIP_REASONS.has(code) || !i18n.exists(`patches:patchJobDetail.skipReasons.${code}`, { lng: 'en' }));
    expect(missing).toEqual([]);
  });

  it('knows no reason without a sentence', () => {
    expect([...PATCH_SKIP_REASONS].filter((code) => !i18n.exists(`patches:patchJobDetail.skipReasons.${code}`, { lng: 'en' }))).toEqual([]);
  });
});
