import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  isCommandFailure,
  classifyCommandFailure,
  mapCommandFailure,
  buildBulkItemFailure,
  auditErrorMessage,
  buildSingleItemUploadBody,
  buildCommandFailureResponse,
  CLOUDFLARE_SWALLOWED_STATUSES,
} from './fileBrowserHelpers';
import { ERROR_CODES } from '@breeze/shared';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';
import { DEVICE_UNREACHABLE_ERROR, type CommandResult } from '../../services/commandQueue';

describe('isCommandFailure', () => {
  it('treats failed status as a failure', () => {
    expect(isCommandFailure({ status: 'failed', error: 'boom' })).toBe(true);
  });

  it('treats timeout status as a failure (this is the latent-bug fix)', () => {
    // The pre-fix code only checked status === 'failed', which let timeouts
    // fall through to JSON.parse(result.stdout) and surface a confusing 500.
    expect(isCommandFailure({ status: 'timeout', error: 'timed out' })).toBe(true);
  });

  it('treats completed status as success', () => {
    expect(isCommandFailure({ status: 'completed', stdout: '{}' })).toBe(false);
  });
});

// Every distinct agent failure string this API can surface, taken verbatim
// from agent/internal/remote/tools/fileops.go. Used by the Cloudflare guard
// below so the invariant is asserted against real inputs rather than a
// hand-picked few.
const REAL_AGENT_ERRORS: readonly string[] = [
  'file too large: 8981850 bytes (max 1048576 bytes)',
  'file write payload too large: 9000000 bytes (max 4194304 bytes)',
  'path is a directory, not a file',
  'read denied on sensitive path: /Users/x/Library/Keychains',
  'operation denied on system path: C:\\Windows\\System32',
  'recursive delete denied on top-level path: C:\\ProgramData\\Foo\\bar.txt',
  'delete denied: cannot verify directory contents: permission denied',
  'cannot copy directory into itself: /a -> /a/b',
  'cannot restore: path already exists: /home/user/report.pdf',
  'directory too large to clear for /tmp (over 5000 entries)',
  'trash metadata exceeds maximum size of 65536 bytes',
  'unsupported encoding: rot13',
  'path is required',
  'trashId is required',
  'path does not exist: C:\\nope.txt',
  'source path does not exist: /missing',
  'trash item not found: abc123',
  'failed to read file: input/output error',
  'failed to stat file: permission denied',
  'failed to rename file: device or resource busy',
  'Permission denied',
  DEVICE_UNREACHABLE_ERROR,
  'Device is offline, cannot execute command',
  'Command timed out after 30000ms',
  '',
];

describe('Cloudflare 502/504 invariant', () => {
  // The bug this whole classifier exists to prevent: Cloudflare replaces an
  // origin 502 or 504 body with its own branded HTML page, so the client's
  // response.json() throws and every message collapses to a generic
  // "Failed to ...". A user was told "Failed to download" when the agent had
  // said "file too large: 8981850 bytes (max 1048576 bytes)".
  //
  // This is a property test, not an example test: it must hold for inputs
  // nobody thought to enumerate, including ones a future agent version adds.
  it('never classifies any real agent error as a Cloudflare-swallowed status', () => {
    for (const error of REAL_AGENT_ERRORS) {
      for (const mutating of [false, true]) {
        for (const status of ['failed', 'timeout'] as const) {
          const failure = classifyCommandFailure({ status, error }, { mutating });
          expect(
            CLOUDFLARE_SWALLOWED_STATUSES,
            `${status}/${error || '<empty>'} (mutating=${mutating}) classified as ${failure.status}`,
          ).not.toContain(failure.status);
        }
      }
    }
  });

  it('pins the swallowed set to 502 and 504', () => {
    expect([...CLOUDFLARE_SWALLOWED_STATUSES].sort()).toEqual([502, 504]);
  });
});

describe('classifyCommandFailure', () => {
  it('maps a size-cap refusal to 422 and keeps the agent numbers verbatim', () => {
    // The exact production failure. The technician needs the bytes, not a
    // generic "Failed to download".
    const failure = classifyCommandFailure({
      status: 'failed',
      error: 'file too large: 8981850 bytes (max 1048576 bytes)',
    });
    expect(failure).toEqual({
      kind: ERROR_CODES.AGENT_COMMAND_REJECTED,
      code: ERROR_CODES.AGENT_COMMAND_REJECTED,
      message: 'file too large: 8981850 bytes (max 1048576 bytes)',
      status: 422,
    });
  });

  it.each([
    'path is a directory, not a file',
    'read denied on sensitive path: /Users/x/Library/Keychains',
    'operation denied on system path: C:\\Windows\\System32',
    'recursive delete denied on top-level path: C:\\ProgramData\\Foo\\bar.txt',
    'cannot copy directory into itself: /a -> /a/b',
    'unsupported encoding: rot13',
    'destPath is required',
  ])('classifies the deterministic refusal %j as 422', (error) => {
    const failure = classifyCommandFailure({ status: 'failed', error });
    expect(failure.kind).toBe(ERROR_CODES.AGENT_COMMAND_REJECTED);
    expect(failure.status).toBe(422);
  });

  it.each([
    'path does not exist: C:\\nope.txt',
    'source path does not exist: /missing',
    'trash item not found: abc123',
  ])('classifies the absent path %j as 404', (error) => {
    // Two of these three do not contain the words "not found", which is why
    // the download route's old local `includes('not found')` test missed them
    // and answered 502 for a plain mistyped path.
    const failure = classifyCommandFailure({ status: 'failed', error });
    expect(failure.kind).toBe(ERROR_CODES.PATH_NOT_FOUND);
    expect(failure.status).toBe(404);
  });

  it('classifies an already-exists restore as a 409 conflict, not a generic refusal', () => {
    const failure = classifyCommandFailure({
      status: 'failed',
      error: 'cannot restore: path already exists: /home/user/report.pdf',
    });
    expect(failure.kind).toBe(ERROR_CODES.PATH_CONFLICT);
    expect(failure.status).toBe(409);
  });

  it('degrades an unrecognised failure to 500 rather than claiming the user can fix it', () => {
    // Prose matching cannot recognise everything. The safe direction is to
    // over-report a server fault, not to tell a technician their request was
    // invalid when the device actually hit a disk error.
    const failure = classifyCommandFailure({
      status: 'failed',
      error: 'failed to read file: input/output error',
    });
    expect(failure.kind).toBe(ERROR_CODES.AGENT_EXECUTION_FAILED);
    expect(failure.status).toBe(500);
  });
});

describe('mapCommandFailure', () => {
  it('maps DEVICE_UNREACHABLE_ERROR to 503 with the sentinel message', () => {
    const result: CommandResult = { status: 'failed', error: DEVICE_UNREACHABLE_ERROR };
    expect(mapCommandFailure(result, 'fallback')).toEqual({
      kind: ERROR_CODES.DEVICE_UNREACHABLE,
      code: ERROR_CODES.DEVICE_UNREACHABLE,
      message: DEVICE_UNREACHABLE_ERROR,
      status: 503,
    });
  });

  it('maps timeout status to 503 with the friendly retry message', () => {
    const result: CommandResult = { status: 'timeout', error: 'Command timed out after 30000ms' };
    const mapped = mapCommandFailure(result, 'fallback');
    expect(mapped.status).toBe(503);
    expect(mapped.code).toBe(ERROR_CODES.AGENT_TIMEOUT);
    expect(mapped.message).toMatch(/didn't respond in time/i);
    expect(mapped.message).toMatch(/please try again/i);
  });

  it('maps "timed out" error string to a timeout even when status is failed', () => {
    // Some agent paths return status='failed' with a timeout-shaped error
    // string. The regex fallback must still classify these as timeouts so the
    // user gets the same UI treatment.
    const result: CommandResult = { status: 'failed', error: 'agent: command timed out at 30s' };
    const mapped = mapCommandFailure(result, 'fallback');
    expect(mapped.code).toBe(ERROR_CODES.AGENT_TIMEOUT);
    expect(mapped.status).toBe(503);
    expect(mapped.message).toMatch(/didn't respond in time/i);
  });

  it('maps "did not complete" error string to a timeout', () => {
    const result: CommandResult = { status: 'failed', error: 'Command did not complete' };
    expect(mapCommandFailure(result, 'fallback').code).toBe(ERROR_CODES.AGENT_TIMEOUT);
  });

  it('regex matching is case-insensitive', () => {
    const result: CommandResult = { status: 'failed', error: 'COMMAND TIMED OUT' };
    expect(mapCommandFailure(result, 'fallback').code).toBe(ERROR_CODES.AGENT_TIMEOUT);
  });

  it('uses the mutating message when opts.mutating is true', () => {
    const result: CommandResult = { status: 'timeout', error: 'Command timed out after 60000ms' };
    const mapped = mapCommandFailure(result, 'fallback', { mutating: true });
    expect(mapped.message).toMatch(/may have completed/i);
    expect(mapped.message).toMatch(/refresh to verify/i);
    // Critical: must NOT tell the user to "try again" — that's dangerous for
    // mutations whose final state is unknown.
    expect(mapped.message).not.toMatch(/please try again/i);
    expect(mapped.unverified).toBe(true);
  });

  it('a change that was never sent is not said to have maybe happened (#15350)', () => {
    const result = { status: 'timeout', error: 'Command timed out after 30000ms', neverSent: true, provenance: 'server_outcome' } as CommandResult;
    const mapped = mapCommandFailure(result, 'fallback', { mutating: true });
    expect(mapped).toMatchObject({ status: 503, code: 'DEVICE_UNREACHABLE' });
    expect(mapped.message).toContain('never sent');
    expect(mapped.unverified).toBeUndefined();
    expect(auditErrorMessage(result)).not.toContain('[unverified]');
    expect(mapCommandFailure(result, 'fallback').message).toBe(DEVICE_UNREACHABLE_ERROR);
  });

  it('does not mark a read-only timeout as unverified', () => {
    const result: CommandResult = { status: 'timeout', error: 'Command timed out after 30000ms' };
    expect(mapCommandFailure(result, 'fallback').unverified).toBeUndefined();
  });

  it('maps offline-shaped errors to 503 with a clean message', () => {
    const result: CommandResult = {
      status: 'failed',
      error: 'Device is offline, cannot execute command',
    };
    expect(mapCommandFailure(result, 'fallback')).toEqual({
      kind: ERROR_CODES.DEVICE_OFFLINE,
      code: ERROR_CODES.DEVICE_OFFLINE,
      message: 'The device is offline.',
      status: 503,
    });
  });

  it('maps unknown-status devices to 503', () => {
    const result: CommandResult = { status: 'failed', error: 'Device is unknown' };
    expect(mapCommandFailure(result, 'fallback').status).toBe(503);
  });

  // The queue refuses every non-online device with one sentence,
  // `Device is ${device.status}, cannot execute command` (commandQueue.ts:832,
  // 1013), and `device_status` has seven values. Collapsing all of them to
  // "The device is offline." is wrong five times out of six.
  it.each([
    ['maintenance', 'The device is maintenance and cannot run commands.'],
    ['decommissioned', 'The device is decommissioned and cannot run commands.'],
    ['quarantined', 'The device is quarantined and cannot run commands.'],
    ['updating', 'The device is updating and cannot run commands.'],
    ['pending', 'The device is pending and cannot run commands.'],
  ])('names a %s device rather than calling it offline', (deviceState, expected) => {
    const result: CommandResult = {
      status: 'failed',
      error: `Device is ${deviceState}, cannot execute command`,
    };
    const failure = mapCommandFailure(result, 'fallback');

    expect(failure.code).toBe(ERROR_CODES.DEVICE_OFFLINE);
    expect(failure.status).toBe(503);
    expect(failure.message).toBe(expected);
  });

  it('does not echo unrecognised internal text back with a confident 503', () => {
    // The guard regex admits bare `is offline` / `is unknown` shapes that the
    // queue sentence does not cover. They keep the generic message rather than
    // passing raw internal wording through — unclassified text belongs on the
    // 500 fallback, not on a 503 that asserts we know what happened.
    const result: CommandResult = { status: 'failed', error: 'Relay says the host is unknown' };
    expect(mapCommandFailure(result, 'fallback').message).toBe('The device is offline.');
  });

  it('falls through to 500 with the raw error for unclassified failures', () => {
    const result: CommandResult = { status: 'failed', error: 'Permission denied' };
    expect(mapCommandFailure(result, 'fallback')).toEqual({
      kind: ERROR_CODES.AGENT_EXECUTION_FAILED,
      code: ERROR_CODES.AGENT_EXECUTION_FAILED,
      message: 'Permission denied',
      status: 500,
    });
  });

  it('uses the fallback string when no error is present', () => {
    const result: CommandResult = { status: 'failed' };
    expect(mapCommandFailure(result, 'Failed to do the thing.')).toEqual({
      kind: ERROR_CODES.AGENT_EXECUTION_FAILED,
      code: ERROR_CODES.AGENT_EXECUTION_FAILED,
      message: 'Failed to do the thing.',
      status: 500,
    });
  });

  it('does NOT mistake DEVICE_UNREACHABLE_ERROR for offline (sentinel takes precedence)', () => {
    // The unreachable sentinel must always map to 503 with its own message,
    // even though it contains words that the offline regex might match.
    const result: CommandResult = { status: 'failed', error: DEVICE_UNREACHABLE_ERROR };
    const mapped = mapCommandFailure(result, 'fallback');
    expect(mapped.message).toBe(DEVICE_UNREACHABLE_ERROR);
    expect(mapped.message).not.toBe('The device is offline.');
  });
});

describe('buildBulkItemFailure', () => {
  it('marks timeouts as unverified with refresh-to-verify guidance', () => {
    const result: CommandResult = { status: 'timeout', error: 'Command timed out after 60000ms' };
    const failure = buildBulkItemFailure(result);
    expect(failure.unverified).toBe(true);
    // Wording is now shared with mapCommandFailure's mutating branch rather
    // than duplicated here; the safety guidance is what must hold.
    expect(failure.message).toMatch(/may have completed/i);
    expect(failure.message).toMatch(/refresh to verify/i);
    expect(failure.message).not.toMatch(/please try again/i);
  });

  it('marks a timeout-shaped error on failed status as unverified too', () => {
    // Regression: this helper used to test `status === 'timeout'` literally
    // while mapCommandFailure also recognised timeout-shaped prose. A bulk
    // delete that timed out but reported status='failed' was therefore
    // presented as a verified failure that was safe to retry — against a
    // device that may already have deleted the file.
    const result: CommandResult = { status: 'failed', error: 'agent: command timed out at 60s' };
    const failure = buildBulkItemFailure(result);
    expect(failure.unverified).toBe(true);
    expect(failure.message).toMatch(/refresh to verify/i);
  });

  it('non-timeout failures are not flagged as unverified', () => {
    const result: CommandResult = { status: 'failed', error: 'Permission denied' };
    const failure = buildBulkItemFailure(result);
    expect(failure.unverified).toBe(false);
    expect(failure.message).toBe('Permission denied');
    expect(failure.code).toBe(ERROR_CODES.AGENT_EXECUTION_FAILED);
  });

  it('passes the unreachable sentinel through with unverified=false', () => {
    // When the API short-circuits with DEVICE_UNREACHABLE_ERROR the operation
    // never reached the device, so there is nothing to verify.
    const result: CommandResult = { status: 'failed', error: DEVICE_UNREACHABLE_ERROR };
    const failure = buildBulkItemFailure(result);
    expect(failure.unverified).toBe(false);
    expect(failure.message).toBe(DEVICE_UNREACHABLE_ERROR);
  });
});

describe('an agent that stopped while the command ran, and says so itself', () => {
  // As the agent writes them; the test reads them from its source.
  const TEXTS = [
    ['agent restarted while command was running', 'command_journal.go'],
    ['command execution interrupted during shutdown', 'heartbeat.go'],
  ] as const;
  const answer = (error: string, more: Partial<CommandResult> = {}): CommandResult => ({ status: 'failed', error, provenance: 'agent_result', ...more });
  const noAnswer: CommandResult = { status: 'timeout', error: 'Command timed out', provenance: 'server_outcome' };
  const unreachable: CommandResult = { status: 'failed', error: DEVICE_UNREACHABLE_ERROR, provenance: 'server_outcome' };

  it.each(TEXTS)('"%s" is what %s sends', (text, file) => {
    expect(readFileSync(join(__dirname, '../../../../../agent/internal/heartbeat', file), 'utf8')).toContain(`"${text}"`);
  });

  it.each(TEXTS)('"%s": a change is told like one that got no answer, a read like a device that is not reachable', (text) => {
    const change = classifyCommandFailure(answer(text), { mutating: true });
    expect(change).toEqual(classifyCommandFailure(noAnswer, { mutating: true }));
    expect(change.unverified).toBe(true);
    expect(classifyCommandFailure(answer(text))).toEqual(classifyCommandFailure(unreachable));
    expect(auditErrorMessage(answer(text))).toBe(`[unverified] ${text}`);
    expect(auditErrorMessage(answer(text), { mutating: false })).toBe(text);
  });

  it.each(TEXTS)('"%s" counts too when the server could not record the answer', (text) => {
    expect(classifyCommandFailure(answer(text, { status: 'result_processing_failed' as CommandResult['status'], agentStatus: 'failed' }), { mutating: true }).unverified).toBe(true);
  });

  it.each(TEXTS)('"%s" inside a longer text is not that answer', (text) => {
    for (const error of [`open C:\\${text}: access denied`, `${text}.txt`, ` ${text}`, `${text}\n`, text.toUpperCase()]) {
      const failure = classifyCommandFailure(answer(error), { mutating: true });
      expect(failure.unverified, error).toBeUndefined();
      expect(failure.message, error).toBe(error);
    }
  });

  it.each(TEXTS)('"%s" counts only as an answer of the agent', (text) => {
    for (const provenance of ['no_row', 'refused_before_send', undefined] as const) {
      expect(classifyCommandFailure(answer(text, { provenance }), { mutating: true }).unverified, provenance).toBeUndefined();
    }
  });
});

describe('an action whose command was written but not answered', () => {
  const unreachable: CommandResult = { status: 'failed', error: DEVICE_UNREACHABLE_ERROR, commandId: 'c1', provenance: 'server_outcome' };

  it('is unverified when the device was not reachable: the next heartbeat can still deliver it', () => {
    const failure = classifyCommandFailure(unreachable, { mutating: true });
    expect(failure).toMatchObject({ code: ERROR_CODES.DEVICE_UNREACHABLE, status: 503, unverified: true });
    expect(failure.message).toMatch(/may still .*check/i);
    expect(buildBulkItemFailure(unreachable)).toMatchObject({ unverified: true });
    expect(buildSingleItemUploadBody(unreachable, 'x')).toMatchObject({ unverified: true, code: ERROR_CODES.DEVICE_UNREACHABLE });
    expect(auditErrorMessage(unreachable)).toBe(`[unverified] ${DEVICE_UNREACHABLE_ERROR}`);
  });

  it('is unverified when it was cancelled after it may have been sent', () => {
    const cancelled: CommandResult = { status: 'failed', error: 'Command cancelled', provenance: 'server_outcome' };
    expect(classifyCommandFailure(cancelled, { mutating: true })).toMatchObject({ code: ERROR_CODES.AGENT_EXECUTION_FAILED, unverified: true });
  });

  it.each(['no_row', 'refused_before_send', 'agent_result', undefined] as const)('stays a failure with provenance %s', (provenance) => {
    for (const error of [DEVICE_UNREACHABLE_ERROR, 'Permission denied', 'Device is offline, cannot execute command']) {
      const failure = classifyCommandFailure({ status: 'failed', error, provenance }, { mutating: true });
      expect(failure.unverified, error).toBeUndefined();
    }
    expect(classifyCommandFailure({ ...unreachable, provenance }, { mutating: true }).message).toBe(DEVICE_UNREACHABLE_ERROR);
  });

  it('is unverified when the device said that it was done and the server could not record it', () => {
    const parked: CommandResult = { status: 'failed', error: 'The agent reported a result, but the server could not record it. Run the command again.', agentStatus: 'completed', provenance: 'agent_result' };
    const failure = classifyCommandFailure(parked, { mutating: true });
    expect(failure.unverified).toBe(true);
    expect(failure.message).not.toMatch(/Run the command/);
    expect(classifyCommandFailure({ ...parked, agentStatus: 'failed' }, { mutating: true }).unverified).toBeUndefined();
    expect(classifyCommandFailure(parked).unverified).toBeUndefined();
  });

  it('stays a failure for a read, which changes nothing', () => {
    expect(classifyCommandFailure(unreachable)).toEqual({
      kind: ERROR_CODES.DEVICE_UNREACHABLE, code: ERROR_CODES.DEVICE_UNREACHABLE, message: DEVICE_UNREACHABLE_ERROR, status: 503,
    });
  });
});

describe('auditErrorMessage', () => {
  it('tags timeouts with [unverified] so admins can spot them in audit logs', () => {
    const result: CommandResult = { status: 'timeout', error: 'Command timed out after 60000ms' };
    expect(auditErrorMessage(result)).toBe('[unverified] Command timed out after 60000ms');
  });

  it('tags a timeout-shaped error on failed status as unverified', () => {
    // The audit trail and the API response must not disagree about whether the
    // device's final state was confirmed.
    const result: CommandResult = { status: 'failed', error: 'agent: command timed out at 60s' };
    expect(auditErrorMessage(result)).toBe('[unverified] agent: command timed out at 60s');
  });

  it('tags timeouts even when result.error is missing', () => {
    const result: CommandResult = { status: 'timeout' };
    const msg = auditErrorMessage(result);
    expect(msg).toMatch(/^\[unverified\]/);
    expect(msg).toMatch(/timed out|not confirmed/i);
  });

  it('returns the raw error untouched for non-timeout failures', () => {
    const result: CommandResult = { status: 'failed', error: 'Permission denied' };
    expect(auditErrorMessage(result)).toBe('Permission denied');
  });

  it('returns undefined when there is no error to record', () => {
    const result: CommandResult = { status: 'completed' };
    expect(auditErrorMessage(result)).toBeUndefined();
  });
});

describe('buildSingleItemUploadBody', () => {
  it('marks timeout results as unverified with the mutating message', () => {
    const result: CommandResult = { status: 'timeout', error: 'Command timed out after 30000ms' };
    const body = buildSingleItemUploadBody(result, 'Upload failed.');
    expect(body.unverified).toBe(true);
    expect(body.error).toMatch(/may have completed/i);
    expect(body.error).toMatch(/refresh to verify/i);
    expect(body.status).toBe(503);
    expect(body.code).toBe(ERROR_CODES.AGENT_TIMEOUT);
  });

  it('keeps unverified distinct from offline now that both answer 503', () => {
    // This helper used to infer "timeout" from `status === 504`. Once timeout
    // and offline both answer 503, a status test would silently drop the
    // warning that the upload may have landed on the device.
    const timedOut = buildSingleItemUploadBody(
      { status: 'timeout', error: 'Command timed out after 30000ms' },
      'Upload failed.',
    );
    const offline = buildSingleItemUploadBody(
      { status: 'failed', error: 'Device is offline, cannot execute command' },
      'Upload failed.',
    );
    expect(timedOut.status).toBe(offline.status);
    expect(timedOut.unverified).toBe(true);
    expect(offline.unverified).toBeUndefined();
  });

  it('does not mark hard failures as unverified', () => {
    const result: CommandResult = { status: 'failed', error: 'permission denied' };
    const body = buildSingleItemUploadBody(result, 'Upload failed.');
    expect(body.unverified).toBeUndefined();
    expect(body.error).toBe('permission denied');
    expect(body.status).toBe(500);
  });

  it('maps an oversized write refusal to 422 with the agent numbers intact', () => {
    const result: CommandResult = {
      status: 'failed',
      error: 'file write payload too large: 9000000 bytes (max 4194304 bytes)',
    };
    const body = buildSingleItemUploadBody(result, 'Upload failed.');
    expect(body.status).toBe(422);
    expect(body.error).toMatch(/max 4194304 bytes/);
  });

  it('maps timeout-shaped error strings on failed status to unverified', () => {
    const result: CommandResult = { status: 'failed', error: 'agent: command timed out at 30s' };
    const body = buildSingleItemUploadBody(result, 'Upload failed.');
    expect(body.unverified).toBe(true);
    expect(body.status).toBe(503);
  });

  it('maps DEVICE_UNREACHABLE_ERROR to 503 without unverified', () => {
    const result: CommandResult = { status: 'failed', error: DEVICE_UNREACHABLE_ERROR };
    const body = buildSingleItemUploadBody(result, 'Upload failed.');
    expect(body.unverified).toBeUndefined();
    expect(body.status).toBe(503);
  });
});

// The shared response builder the non-file-browser systemTools routes adopted
// in #4025. Those routes previously hand-rolled `{ error }` + a status at ~25
// call sites; centralising the shape is what stops one of them from quietly
// dropping the `unverified` flag on a state-changing timeout.
describe('buildCommandFailureResponse', () => {
  it('marks a mutating timeout unverified so the caller warns before a retry', () => {
    const { body, status } = buildCommandFailureResponse(
      { status: 'timeout', error: 'Command timed out after 15000ms' },
      'Failed to kill process',
      { mutating: true },
    );

    expect(status).toBe(503);
    expect(body.code).toBe(ERROR_CODES.AGENT_TIMEOUT);
    expect(body.unverified).toBe(true);
    expect(body.error).toContain('may have completed');
  });

  it('omits unverified entirely on a read-only timeout', () => {
    const { body, status } = buildCommandFailureResponse(
      { status: 'timeout', error: 'Command timed out after 60000ms' },
      'Failed to get processes',
    );

    expect(status).toBe(503);
    expect(body.code).toBe(ERROR_CODES.AGENT_TIMEOUT);
    // Absent, not `false` — the routes spread this straight into c.json and a
    // literal `unverified: false` would read as a deliberate "we checked".
    expect('unverified' in body).toBe(false);
    expect(body.error).toContain('Please try again');
  });

  it('reproduces the 404 the routes used to derive from a "not found" substring', () => {
    // Verbatim from agent/internal/remote/tools/services_windows.go:89 and
    // tasks_windows.go:276 — the substring test these routes dropped.
    for (const error of ['service not found: WinRM', 'task not found: \\Backup\\Daily']) {
      const { body, status } = buildCommandFailureResponse({ status: 'failed', error }, 'fallback');
      expect(status).toBe(404);
      expect(body.code).toBe(ERROR_CODES.PATH_NOT_FOUND);
      expect(body.error).toBe(error);
    }
  });

  it('applies the fallback when the agent gave us nothing to show', () => {
    const { body } = buildCommandFailureResponse({ status: 'failed' }, 'Failed to list tasks');
    expect(body.error).toBe('Failed to list tasks');
  });

  it('never answers with a Cloudflare-swallowed status for any real agent error', () => {
    for (const error of REAL_AGENT_ERRORS) {
      for (const mutating of [false, true]) {
        for (const status of ['failed', 'timeout'] as const) {
          const response = buildCommandFailureResponse({ status, error }, 'fallback', { mutating });
          expect(
            CLOUDFLARE_SWALLOWED_STATUSES,
            `${status}/${error || '<empty>'} (mutating=${mutating}) answered ${response.status}`,
          ).not.toContain(response.status);
        }
      }
    }
  });
});

describe('a command refused because the device organization or partner is not active', () => {
  const refused: CommandResult = {
    status: 'failed',
    error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
    refusal: 'tenant_inactive',
    provenance: 'no_row',
  };

  it('is its own failure kind: 409 TENANT_INACTIVE with the plain message', () => {
    for (const mutating of [false, true]) {
      const failure = classifyCommandFailure(refused, { mutating });
      expect(failure).toEqual({
        kind: 'TENANT_INACTIVE',
        code: 'TENANT_INACTIVE',
        status: 409,
        message: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      });
    }
  });

  it('is not reported as unverified or retryable, single or bulk', () => {
    expect(buildCommandFailureResponse(refused, 'Failed to list services.', { mutating: true })).toEqual({
      body: { error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE, code: 'TENANT_INACTIVE' },
      status: 409,
    });
    expect(buildBulkItemFailure(refused)).toEqual({
      message: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      code: 'TENANT_INACTIVE',
      unverified: false,
    });
    expect(auditErrorMessage(refused)).toBe(TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE);
  });

  it('is recognised by its code, not by its text', () => {
    const textOnly: CommandResult = { status: 'failed', error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE };
    expect(classifyCommandFailure(textOnly).code).toBe(ERROR_CODES.AGENT_EXECUTION_FAILED);
  });
});
