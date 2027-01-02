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
const uninstallDrain = read('../../../../api/src/services/deviceUninstallDrain.ts');
const restartHold = read('../../../../api/src/services/patchRestartHold.ts');

/** The files that cancel every kind of queued command of a device, patch installs and scans too. */
const DEVICE_WIDE_CANCELS = {
  'the next scheduled run': read('../../../../api/src/jobs/patchSchedulerWorker.ts'),
  'a cancel by a person': deviceCommands,
  'a suspended partner': read('../../../../api/src/routes/admin/abuse.ts'),
  'an organization that is closed': read('../../../../api/src/services/tenantOffboarding.ts'),
  'a decommissioned device': read('../../../../api/src/services/deviceDecommission.ts'),
  'a device that moves': read('../../../../api/src/services/deviceOrgMove/moveDeviceOrgInTransaction.ts'),
  'an agent installed again': read('../../../../api/src/services/deviceInstallBoundary/handlers/commands.ts'),
};

/** Names in capitals: a constant with one code, or an object map with several. One that holds a sentence has no code. */
type Names = ReadonlyMap<string, readonly string[]>;

function namesIn(sources: readonly string[]): Names {
  const names = new Map<string, string[]>();
  for (const source of sources) {
    for (const [, name, value] of source.matchAll(/const ([A-Z][A-Z0-9_]+)(?:: [^=]+)? =\s*'([^'\n]*)'/g)) names.set(name!, /^[a-z][a-z0-9_]*$/.test(value!) ? [value!] : []);
    for (const [, name, body] of source.matchAll(/const ([A-Z][A-Z0-9_]+)(?:: [^=]+)? = \{([^{}]*)\}/g)) {
      const values = [...body!.matchAll(/:\s*'([a-z][a-z0-9_]*)'/g)].map((m) => m[1]!);
      if (values.length > 0) names.set(name!, values);
    }
  }
  return names;
}

const apiNames = namesIn([executor, finalizer, ringWork, leftOut, revalidation, authorization, parked, incarnation, uninstallDrain]);

/** The codes a literal, a constant or a look-up in an object map stands for; an unknown name stops the test, so none is passed over. */
function codesOfToken(token: string, names: Names): readonly string[] {
  const literal = /^'([^']*)'$/.exec(token)?.[1];
  const codes = literal === undefined ? names.get(token.replace(/\[[^\]]*\]$/, '')) : [literal];
  if (codes === undefined) throw new Error(`Unknown skip reason "${token}": teach patchSkipReasonCoverage.test.ts where it is defined.`);
  return codes;
}
function codeOf(token: string): string {
  const [code] = codesOfToken(token, apiNames);
  if (code === undefined) throw new Error(`"${token}" is a sentence, not a code.`);
  return code;
}

/** The expression that starts at `from`, up to the comma, semicolon or bracket that ends it. */
function expressionAt(source: string, from: number): string {
  let depth = 0;
  let end = from;
  for (; end < source.length; end += 1) {
    const char = source[end]!;
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) { if (depth === 0) break; depth -= 1; } else if (',;'.includes(char) && depth === 0) break;
  }
  return source.slice(from, end).trim();
}

/** The codes written in an expression: alone, or as a branch of a choice. A variable is not one; its own source is read elsewhere. */
function codesWritten(expression: string, names: Names): string[] {
  return [...`: ${expression}`.matchAll(/[?:]\s*('[a-z][a-z0-9_]*'|[A-Z][A-Z0-9_]+(?:\[[^\]]*\])?)(?![\w.(])/g)].flatMap((m) => codesOfToken(m[1]!, names));
}

/** The reasons of the `result` that a cancelled command is given. A `result` with another status is no cancel. */
function cancelReasons(source: string, names: Names): string[] {
  return [...source.matchAll(/\bresult: (?=\{)/g)].flatMap((match) => {
    const body = expressionAt(source, match.index + match[0].length).slice(1, -1);
    const status = /\bstatus: ([^,\n}]+)/.exec(body)?.[1]?.trim();
    const reason = /\breason: /.exec(body);
    if (!reason || (status !== undefined && status !== "'cancelled'")) return [];
    return codesWritten(expressionAt(body, reason.index + reason[0].length), names);
  });
}

/** The codes that are written straight into the text of a result row. */
function assignedCodes(source: string, names: Names): string[] {
  return [...source.matchAll(/\berrorMessage\s*(?::|=(?![=>]))\s*/g)].flatMap((match) => codesWritten(expressionAt(source, match.index + match[0].length), names));
}

/** Like `cancelReasons`, for a file that is known to write one. */
function cancelReasonsOf(what: string, source: string, names: Names): string[] {
  const found = cancelReasons(source, names);
  if (found.length === 0) throw new Error(`No cancel reason found for ${what}: the source was moved or written in another form.`);
  return found;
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

/** Reasons in the files read by `DEVICE_WIDE_CANCELS` that only the removal of the agent is cancelled for. */
const OTHER_COMMANDS_CANCEL = new Set(['offboarding_window_closed']);

function dispatchCodes(): string[] {
  return union(dispatch, /ok: false;\s*code:/).filter((token) => !OTHER_COMMANDS_DISPATCH.has(token)).map(codeOf);
}

/** What `markDeviceSkipped` is called with: a literal, a constant, a choice of these, or the refusal of the send. */
function executorCodes(): string[] {
  const codesOf = (expression: string): string[] => {
    // `a ? X : b ? Y : Z`: X is always one name, and the rest is an expression again.
    const choice = /^[^?]*\?\s*([\w'.]+)\s*:\s*([\s\S]+)$/.exec(expression);
    if (choice) return [...codesOf(choice[1]!), ...codesOf(choice[2]!)];
    return expression === 'res.code' ? dispatchCodes() : [...codesOfToken(expression, apiNames)];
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
    // What the device's history says of a command that was cancelled, and the job when it is settled from the command.
    ...Object.entries(DEVICE_WIDE_CANCELS).flatMap(([what, source]) => cancelReasonsOf(what, source, apiNames)).filter((code) => !OTHER_COMMANDS_CANCEL.has(code)),
    ...cancelReasonsOf('a closed run', executor, apiNames),
    ...[executor, finalizer, ringWork, restartHold].flatMap((source) => assignedCodes(source, apiNames)),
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
      'tenant_offboarding', 'partner_suspended_for_abuse', 'superseded_by_reattach', 'device_moved_org', 'job_timed_out_device',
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

describe('the reader of the codes, with made-up sources', () => {
  const names = namesIn([
    "const A_CLOSED_RUN = 'a_closed_run' as const; export const TYPED: string = 'a_typed_one'; const SENTENCE = 'The app was gone';",
    "const BY_STATE: Record<string, string> = {\n  lost: 'device_lost',\n  sold: 'device_sold',\n};",
  ]);

  it.each([
    ['a literal', "set({ status: 'cancelled', result: { status: 'cancelled', reason: 'by_hand', cancelledBy: id } })", ['by_hand']],
    ['several lines', "result: {\n  status: 'cancelled',\n  reason: 'by_hand',\n  cancelledBy: x(1, 2),\n}", ['by_hand']],
    ['no status, the helper adds it', "cancelDeviceCommands({ result: { reason: 'by_hand' }, where })", ['by_hand']],
    ['a constant', 'result: { reason: A_CLOSED_RUN }', ['a_closed_run']],
    ['a constant with a type', 'result: { reason: TYPED }', ['a_typed_one']],
    ['an object map', 'result: { reason: BY_STATE[device.state], cancelledBy }', ['device_lost', 'device_sold']],
    ['a choice', "result: { reason: late ? A_CLOSED_RUN : 'by_hand' }", ['a_closed_run', 'by_hand']],
    ['a timeout, which is no cancel', "result: { status: TIMEOUT, reason: 'marked_failed' }", []],
    ['a variable, whose source is read elsewhere', 'result: { reason: input.reason }', []],
  ])('finds the reason of a cancel: %s', (_form, source, codes) => {
    expect(cancelReasons(source, names)).toEqual(codes);
  });

  it.each([
    ['a literal', "values({ status: 'skipped', errorMessage: 'by_hand', output: null })", ['by_hand']],
    ['a statement', "row.errorMessage = 'by_hand';", ['by_hand']],
    ['an object map', 'values({ errorMessage: BY_STATE[state] })', ['device_lost', 'device_sold']],
    ['a choice, not what it compares', "const errorMessage =\n  kind === 'cancelled' ? A_CLOSED_RUN : message;", ['a_closed_run']],
    ['a sentence, a comparison and null', "errorMessage: 'It timed out', y: 1, errorMessage: SENTENCE, x: row.errorMessage === 'by_hand', errorMessage: null", []],
  ])('finds a code written into a result row: %s', (_form, source, codes) => {
    expect(assignedCodes(source, names)).toEqual(codes);
  });

  it('stops at a name it does not know, and at a file in which it finds nothing', () => {
    expect(() => cancelReasons('result: { reason: SOMETHING_NEW }', names)).toThrow('SOMETHING_NEW');
    expect(() => assignedCodes('errorMessage: SOME_MAP[state]', names)).toThrow('SOME_MAP');
    expect(() => cancelReasonsOf('a moved file', 'const nothing = 1;', names)).toThrow('a moved file');
  });
});
